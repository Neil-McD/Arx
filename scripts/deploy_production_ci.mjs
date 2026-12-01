// Automated cloud production deploy on merge to main:
//   1. Preflight: verify pinned Vercel env, Cloudflare Worker secrets, no forbidden
//      Convex prod env, capture Vercel rollback target, and build/typecheck the
//      Cloudflare Worker + production web bundle against wry-hawk-715
//   2. Deploy backend first (Convex prod:wry-hawk-715 via CONVEX_DEPLOY_KEY)
//   3. Deploy Cloudflare Worker (polynet-web, production)
//   4. Deploy Vercel web app in parallel as instant fallback (polynet)
//   5. Live health check: confirm www.polynet.ai (and optional CLOUDFLARE_VERIFY_ORIGIN)
//      serves this exact SHA + production Convex URL
//
// Runs inside GitHub Actions on push to main (after the PR already passed Release Gate).
import { appendFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRODUCTION_AUTHORITY,
  REQUIRED_CLOUDFLARE_AGENT_PRODUCTION_SECRETS,
  VERCEL_CLI,
  WRANGLER_CLI,
  ReleaseError,
  assertExactOriginMain,
  assertForbiddenProductionEnvAbsent,
  assertRequiredCloudflareSecrets,
  assertRequiredProductionEnv,
  lastDeploymentUrl,
  parseLiveBuildId,
} from "./lib/releaseProduction.mjs";
import { FORBIDDEN_IN_PRODUCTION, settingNames } from "./lib/convexEnvParity.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_POLL_INTERVAL_MS = 10_000;
const LIVE_POLL_ATTEMPTS = 18;
const LIVE_BUNDLE_VERIFY_INTERVAL_MS = 3_000;
const LIVE_BUNDLE_VERIFY_ATTEMPTS = 6;
const MAX_BUNDLE_CHUNKS_SCANNED = 40;

export function requireDeploySecrets(env) {
  const convexDeployKey = String(env.CONVEX_DEPLOY_KEY ?? "").trim();
  const vercelToken = String(env.VERCEL_TOKEN ?? "").trim();
  const cloudflareApiToken = String(env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const cloudflareAccountId = String(env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const missing = [];
  if (!convexDeployKey) missing.push("CONVEX_DEPLOY_KEY");
  if (!vercelToken) missing.push("VERCEL_TOKEN");
  if (!cloudflareApiToken) missing.push("CLOUDFLARE_API_TOKEN");
  if (!cloudflareAccountId) missing.push("CLOUDFLARE_ACCOUNT_ID");
  if (missing.length) {
    throw new ReleaseError("production_deploy_secrets_missing", missing.join(", "));
  }
  const deployKeyPrefix = convexDeployKey.includes("|") ? convexDeployKey.split("|")[0] : "";
  if (deployKeyPrefix && deployKeyPrefix !== PRODUCTION_AUTHORITY.convexDeployment) {
    throw new ReleaseError(
      "production_deploy_wrong_convex_target",
      `expected ${PRODUCTION_AUTHORITY.convexDeployment}, got ${deployKeyPrefix}`,
    );
  }
  if (cloudflareAccountId !== PRODUCTION_AUTHORITY.cloudflareAccountId) {
    throw new ReleaseError(
      "production_deploy_wrong_cloudflare_account",
      `expected ${PRODUCTION_AUTHORITY.cloudflareAccountId}, got ${cloudflareAccountId}`,
    );
  }
  const configuredConvexUrl = String(env.VITE_CONVEX_URL ?? "").trim();
  if (configuredConvexUrl && configuredConvexUrl !== PRODUCTION_AUTHORITY.convexUrl) {
    throw new ReleaseError(
      "production_deploy_wrong_convex_url",
      `expected ${PRODUCTION_AUTHORITY.convexUrl}, got ${configuredConvexUrl}`,
    );
  }
  const configuredConvexSiteUrl = String(env.VITE_CONVEX_SITE_URL ?? "").trim();
  if (configuredConvexSiteUrl && configuredConvexSiteUrl !== PRODUCTION_AUTHORITY.convexSiteUrl) {
    throw new ReleaseError(
      "production_deploy_wrong_convex_site_url",
      `expected ${PRODUCTION_AUTHORITY.convexSiteUrl}, got ${configuredConvexSiteUrl}`,
    );
  }
  return { convexDeployKey, vercelToken, cloudflareApiToken, cloudflareAccountId };
}

export function assertMainRef(env) {
  const ref = String(env.GITHUB_REF ?? "").trim();
  if (ref !== "refs/heads/main") {
    throw new ReleaseError("production_deploy_non_main_ref", ref || "<missing>");
  }
}

export function assertNoForbiddenConvexProdEnv(envListOutput) {
  const names = settingNames(envListOutput);
  const forbidden = FORBIDDEN_IN_PRODUCTION.filter((name) => names.has(name));
  if (forbidden.length) {
    throw new ReleaseError("production_release_settings_forbidden", forbidden.join(","));
  }
}

function normalizeOptionalOrigin(raw) {
  const trimmed = String(raw ?? "").trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ReleaseError("production_deploy_invalid_verify_origin", trimmed);
  }
  if (parsed.protocol !== "https:") {
    throw new ReleaseError("production_deploy_invalid_verify_origin", trimmed);
  }
  return parsed.origin;
}

async function pollOriginBuildId(deps, origin, headSha) {
  for (let attempt = 0; attempt < LIVE_POLL_ATTEMPTS; attempt += 1) {
    try {
      const versionText = await deps.fetchText(`${origin}/version.json`);
      if (parseLiveBuildId(versionText) === headSha) return true;
    } catch {
      // Retry until propagation settles.
    }
    await deps.sleep(LIVE_POLL_INTERVAL_MS);
  }
  return false;
}

async function verifyOriginEmbedsProductionBackend(deps, origin, expectedConvexHost) {
  let backendMatched = false;
  let lastVerifyError = null;
  for (let attempt = 0; attempt < LIVE_BUNDLE_VERIFY_ATTEMPTS; attempt += 1) {
    lastVerifyError = null;
    try {
      const html = await deps.fetchText(`${origin}/`);
      const entry = html.match(/\/assets\/index-[A-Za-z0-9_-]+\.js/)?.[0];
      if (entry) {
        const entryText = await deps.fetchText(`${origin}${entry}`);
        if (entryText.includes(expectedConvexHost)) {
          backendMatched = true;
          break;
        }
        const chunks = [...new Set(entryText.match(/assets\/[A-Za-z0-9_-]+\.js/g) ?? [])].slice(
          0,
          MAX_BUNDLE_CHUNKS_SCANNED,
        );
        for (const chunk of chunks) {
          if ((await deps.fetchText(`${origin}/${chunk}`)).includes(expectedConvexHost)) {
            backendMatched = true;
            break;
          }
        }
        if (backendMatched) break;
      }
    } catch (error) {
      lastVerifyError = error;
    }
    if (attempt + 1 < LIVE_BUNDLE_VERIFY_ATTEMPTS) {
      await deps.sleep(LIVE_BUNDLE_VERIFY_INTERVAL_MS);
    }
  }
  if (!backendMatched) {
    if (lastVerifyError) throw lastVerifyError;
    throw new ReleaseError("production_release_backend_mismatch", `${origin} -> ${expectedConvexHost}`);
  }
}

export async function runCloudProductionDeploy(deps) {
  assertMainRef(deps.env);
  const { convexDeployKey, vercelToken, cloudflareApiToken, cloudflareAccountId } =
    requireDeploySecrets(deps.env);

  const cloudflareVerifyOrigin = normalizeOptionalOrigin(deps.env.CLOUDFLARE_VERIFY_ORIGIN);
  const distinctCloudflareOrigin =
    cloudflareVerifyOrigin && cloudflareVerifyOrigin !== PRODUCTION_AUTHORITY.productionOrigin
      ? cloudflareVerifyOrigin
      : null;

  // Freshness & no-regression guard: reject stale/re-run commits before any mutation.
  deps.git(["fetch", "origin", "refs/heads/main:refs/remotes/origin/main"]);
  const headSha = String(deps.git(["rev-parse", "HEAD"])).trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(headSha)) {
    throw new ReleaseError("production_deploy_invalid_sha", headSha);
  }
  const originMainSha = String(deps.git(["rev-parse", "refs/remotes/origin/main"])).trim().toLowerCase();
  assertExactOriginMain(headSha, originMainSha);

  const liveSha = parseLiveBuildId(await deps.fetchText(`${PRODUCTION_AUTHORITY.productionOrigin}/version.json`));
  if (!liveSha) {
    throw new ReleaseError("production_release_live_build_unreadable");
  }
  if (!deps.gitOk(["cat-file", "-e", `${liveSha}^{commit}`])) {
    throw new ReleaseError("production_release_live_build_unknown", liveSha);
  }
  if (!deps.gitOk(["merge-base", "--is-ancestor", liveSha, headSha])) {
    throw new ReleaseError("production_release_would_regress", JSON.stringify({ liveSha, headSha }));
  }

  let cloudflareAlreadyLive = true;
  if (distinctCloudflareOrigin) {
    try {
      const cfSha = parseLiveBuildId(await deps.fetchText(`${distinctCloudflareOrigin}/version.json`));
      cloudflareAlreadyLive = cfSha === headSha;
    } catch {
      cloudflareAlreadyLive = false;
    }
  }
  if (liveSha === headSha && cloudflareAlreadyLive) {
    deps.log({ stage: "already_live", headSha });
    return {
      status: "already_live",
      headSha,
      deploymentUrl: null,
      cloudflareWorker: PRODUCTION_AUTHORITY.cloudflareWorkerName,
      rollbackDeploymentId: null,
    };
  }

  const baseEnv = {
    ...deps.env,
    CONVEX_DEPLOY_KEY: convexDeployKey,
    VERCEL_TOKEN: vercelToken,
    VERCEL_ORG_ID: PRODUCTION_AUTHORITY.vercelOrgId,
    VERCEL_PROJECT_ID: PRODUCTION_AUTHORITY.vercelProjectId,
    CLOUDFLARE_API_TOKEN: cloudflareApiToken,
    CLOUDFLARE_ACCOUNT_ID: cloudflareAccountId,
  };
  const vercelArgs = (...args) => [
    ...VERCEL_CLI,
    ...args,
    "--token",
    vercelToken,
    "--scope",
    PRODUCTION_AUTHORITY.vercelOrgId,
  ];
  const wranglerArgs = (...args) => [...WRANGLER_CLI, ...args];

  // 1. Preflight: verify Vercel prod env, Cloudflare Worker secrets, Convex forbidden env,
  // capture Vercel rollback target, and build/typecheck Cloudflare Worker + web bundle.
  const envPayload = JSON.parse(
    deps.capture(
      "npx",
      vercelArgs(
        "env",
        "ls",
        "production",
        "--project",
        PRODUCTION_AUTHORITY.vercelProjectId,
        "--format",
        "json",
        "--non-interactive",
      ),
      baseEnv,
    ),
  );
  assertRequiredProductionEnv(envPayload);
  assertForbiddenProductionEnvAbsent(envPayload);

  const cloudflareSecretsPayload = JSON.parse(
    deps.capture(
      "npx",
      wranglerArgs("secret", "list", "--env", "production", "--format", "json"),
      baseEnv,
    ),
  );
  assertRequiredCloudflareSecrets(cloudflareSecretsPayload);

  const cloudflareAgentSecretsPayload = JSON.parse(
    deps.capture(
      "npx",
      wranglerArgs(
        "secret",
        "list",
        "--config",
        "workers/polynet-agent/wrangler.jsonc",
        "--env",
        "production",
        "--format",
        "json",
      ),
      baseEnv,
    ),
  );
  assertRequiredCloudflareSecrets(
    cloudflareAgentSecretsPayload,
    REQUIRED_CLOUDFLARE_AGENT_PRODUCTION_SECRETS,
  );

  const convexEnvOut = deps.capture("npx", ["convex", "env", "list"], baseEnv);
  assertNoForbiddenConvexProdEnv(convexEnvOut);

  let rollbackDeploymentId = null;
  try {
    const previous = JSON.parse(
      deps.capture("npx", vercelArgs("inspect", PRODUCTION_AUTHORITY.productionOrigin, "--format", "json"), baseEnv),
    );
    rollbackDeploymentId = String(previous?.id ?? "").trim() || null;
  } catch {
    rollbackDeploymentId = null;
  }

  const cloudflareBuildEnv = {
    ...baseEnv,
    VITE_POLYNET_BUILD_ID: headSha,
    SENTRY_RELEASE: headSha,
    GIT_COMMIT_SHA: headSha,
    CLOUDFLARE_ENV: "production",
    VITE_CONVEX_URL: PRODUCTION_AUTHORITY.convexUrl,
    VITE_CONVEX_SITE_URL: PRODUCTION_AUTHORITY.convexSiteUrl,
  };
  deps.run(
    "npx",
    [
      "tsc",
      "--strict",
      "--noEmit",
      "--target",
      "es2022",
      "--module",
      "esnext",
      "--moduleResolution",
      "bundler",
      "--skipLibCheck",
      "workers/polynet-edge/src/index.ts",
    ],
    cloudflareBuildEnv,
  );
  deps.run("npm", ["--prefix", "workers/polynet-agent", "run", "typecheck"], cloudflareBuildEnv);
  deps.run("npm", ["run", "build"], cloudflareBuildEnv);
  deps.run("npm", ["run", "check:web-bundle-budget"], cloudflareBuildEnv);
  deps.log({ stage: "preflight", headSha, rollbackDeploymentId });

  // 2. Deploy backend first (Convex).
  deps.run("npx", ["convex", "deploy", "--yes", "--typecheck", "enable"], baseEnv);
  deps.log({ stage: "convex_deployed", deployment: PRODUCTION_AUTHORITY.convexDeployment });

  // 3. Deploy Cloudflare Agent DO Worker BEFORE polynet-web so Service Binding stays valid.
  deps.run(
    "npx",
    wranglerArgs(
      "deploy",
      "--config",
      "workers/polynet-agent/wrangler.jsonc",
      "--env",
      "production",
      "--keep-vars",
      "--var",
      `CONVEX_SITE_URL:${PRODUCTION_AUTHORITY.convexSiteUrl}`,
    ),
    cloudflareBuildEnv,
  );
  deps.log({
    stage: "cloudflare_agent_deployed",
    worker: PRODUCTION_AUTHORITY.cloudflareAgentWorkerName,
    headSha,
  });

  // 4. Deploy Cloudflare Web Worker (production) with pinned Convex URLs + preserved runtime vars.
  const wranglerDeployArgs = [
    "deploy",
    "--env",
    "production",
    "--keep-vars",
    "--var",
    `VITE_CONVEX_URL:${PRODUCTION_AUTHORITY.convexUrl}`,
    "--var",
    `VITE_CONVEX_SITE_URL:${PRODUCTION_AUTHORITY.convexSiteUrl}`,
  ];
  const convexPublicKey = String(deps.env.VITE_CONVEX_PUBLIC_KEY ?? "").trim();
  if (convexPublicKey) {
    wranglerDeployArgs.push("--var", `VITE_CONVEX_PUBLIC_KEY:${convexPublicKey}`);
  }
  deps.run("npx", wranglerArgs(...wranglerDeployArgs), cloudflareBuildEnv);
  deps.log({
    stage: "cloudflare_deployed",
    worker: PRODUCTION_AUTHORITY.cloudflareWorkerName,
    headSha,
  });

  // 4. Deploy Vercel web app in parallel as instant fallback during cutover soak.
  const deployOut = deps.capture(
    "npx",
    vercelArgs(
      "deploy",
      "--prod",
      "--non-interactive",
      "--archive=tgz",
      "--build-env",
      `VITE_POLYNET_BUILD_ID=${headSha}`,
      "--build-env",
      `SENTRY_RELEASE=${headSha}`,
      "--build-env",
      `GIT_COMMIT_SHA=${headSha}`,
    ),
    baseEnv,
  );
  const deploymentUrl = lastDeploymentUrl(deployOut);
  if (!deploymentUrl) throw new ReleaseError("production_release_deployment_url_missing");
  deps.log({ stage: "web_deployed", deploymentUrl });

  // 5. Live verification: poll /version.json and confirm production Convex URL is embedded.
  let live = await pollOriginBuildId(deps, PRODUCTION_AUTHORITY.productionOrigin, headSha);
  if (!live) {
    deps.run("npx", vercelArgs("promote", deploymentUrl, "--yes"), baseEnv);
    deps.log({ stage: "web_promoted", deploymentUrl });
    live = await pollOriginBuildId(deps, PRODUCTION_AUTHORITY.productionOrigin, headSha);
  }
  if (!live) {
    throw new ReleaseError(
      "production_release_not_live",
      rollbackDeploymentId ? `rollback target: ${rollbackDeploymentId}` : headSha,
    );
  }

  const expectedConvexHost = new URL(PRODUCTION_AUTHORITY.convexUrl).host;
  await verifyOriginEmbedsProductionBackend(deps, PRODUCTION_AUTHORITY.productionOrigin, expectedConvexHost);

  if (distinctCloudflareOrigin) {
    const cfLive = await pollOriginBuildId(deps, distinctCloudflareOrigin, headSha);
    if (!cfLive) {
      throw new ReleaseError("production_release_cloudflare_not_live", distinctCloudflareOrigin);
    }
    await verifyOriginEmbedsProductionBackend(deps, distinctCloudflareOrigin, expectedConvexHost);
  }

  deps.log({
    stage: "live_verified",
    headSha,
    cloudflareWorker: PRODUCTION_AUTHORITY.cloudflareWorkerName,
    deploymentUrl,
    rollbackDeploymentId,
  });
  return {
    status: "released",
    headSha,
    cloudflareWorker: PRODUCTION_AUTHORITY.cloudflareWorkerName,
    deploymentUrl,
    rollbackDeploymentId,
  };
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const deps = {
    env: process.env,
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    log: (entry) => console.log(`[deploy] ${JSON.stringify(entry)}`),
    git: (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim(),
    gitOk: (args) => spawnSync("git", args, { cwd: root, stdio: "ignore" }).status === 0,
    run: (command, args, env) => {
      const result = spawnSync(command, args, { cwd: root, env, stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new ReleaseError("production_deploy_step_failed", `${command} ${args[0] ?? ""}`);
    },
    capture: (command, args, env) => {
      const result = spawnSync(command, args, { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new ReleaseError("production_deploy_step_failed", `${command} ${args[0] ?? ""}`);
      return result.stdout;
    },
    fetchText: async (url) => {
      const response = await fetch(url, { headers: { "cache-control": "no-cache" } });
      if (!response.ok) throw new ReleaseError("production_deploy_fetch_failed", `${response.status} ${url}`);
      return await response.text();
    },
  };

  runCloudProductionDeploy(deps)
    .then((result) => {
      if (result.status === "already_live") {
        console.log(`\nPASS: production already live at ${result.headSha} (nothing deployed)`);
        return;
      }
      const summary = [
        `### Production Deploy Live`,
        `- **Commit:** \`${result.headSha}\``,
        `- **Site:** ${PRODUCTION_AUTHORITY.productionOrigin}`,
        `- **Cloudflare Worker:** \`${result.cloudflareWorker}\``,
        `- **Vercel fallback deployment:** ${result.deploymentUrl}`,
        `- **Backend:** \`${PRODUCTION_AUTHORITY.convexDeployment}\``,
        result.rollbackDeploymentId ? `- **Instant Vercel rollback target:** \`${result.rollbackDeploymentId}\`` : "",
      ]
        .filter(Boolean)
        .join("\n");
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
      }
      console.log(`\nPASS: production live at ${result.headSha}`);
    })
    .catch((error) => {
      console.error(`\nFAIL: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    });
}
