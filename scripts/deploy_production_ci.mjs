// Automated cloud production deploy on merge to main:
//   1. Preflight: verify Cloudflare Worker secrets (polynet-web + polynet-agent),
//      no forbidden Convex prod env, and build/typecheck Cloudflare Workers +
//      production web bundle against wry-hawk-715
//   2. Deploy backend first (Convex prod:wry-hawk-715 via CONVEX_DEPLOY_KEY)
//   3. Deploy Cloudflare Agent DO Worker (polynet-agent, production)
//   4. Deploy Cloudflare Web Worker (polynet-web, production)
//   5. Confirm consecutive matching production pages, entry bundle and assets.
//
// Runs inside GitHub Actions on push to main.
import { appendFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PRODUCTION_AUTHORITY,
  REQUIRED_CLOUDFLARE_AGENT_PRODUCTION_SECRETS,
  WRANGLER_CLI,
  ReleaseError,
  assertExactOriginMain,
  assertRequiredCloudflareSecrets,
  parseLiveBuildId,
} from "./lib/releaseProduction.mjs";
import { FORBIDDEN_IN_PRODUCTION, settingNames } from "./lib/convexEnvParity.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_POLL_INTERVAL_MS = 10_000;
const LIVE_POLL_ATTEMPTS = 18;
const LIVE_REQUIRED_MATCHES = 3;
const MAX_BUNDLE_CHUNKS_SCANNED = 40;

export function requireDeploySecrets(env) {
  const convexDeployKey = String(env.CONVEX_DEPLOY_KEY ?? "").trim();
  const cloudflareApiToken = String(env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const cloudflareAccountId = String(env.CLOUDFLARE_ACCOUNT_ID ?? "").trim();
  const missing = [];
  if (!convexDeployKey) missing.push("CONVEX_DEPLOY_KEY");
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
  return { convexDeployKey, cloudflareApiToken, cloudflareAccountId };
}

export function assertMainRef(env) {
  const ref = String(env.GITHUB_REF ?? "").trim();
  if (ref !== "refs/heads/main") {
    throw new ReleaseError("production_deploy_non_main_ref", ref || "<missing>");
  }
}

export function parseWranglerJsonOutput(raw) {
  const text = String(raw ?? "").trim();
  try {
    return JSON.parse(text);
  } catch {
    // Wrangler CLI occasionally prints banners/warnings before or after JSON on stdout.
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start !== -1 && end > start) {
      return JSON.parse(text.slice(start, end + 1));
    }
    throw new ReleaseError("production_deploy_wrangler_json_unreadable", text.slice(0, 200));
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

function entryAssets(html) {
  const entry = html.match(/<script\b[^>]*\bsrc="(\/assets\/index-[\w-]+\.js)"/i)?.[1];
  const preloads = [...new Set([...html.matchAll(
    /<link\b[^>]*\brel="(?:modulepreload|stylesheet)"[^>]*\bhref="(\/assets\/[\w.-]+\.(?:js|css))"/gi,
  )].map(match => match[1]))].sort();
  if (!entry || !preloads.some(p => p.endsWith(".css")) || !preloads.some(p => p.endsWith(".js"))) {
    throw new ReleaseError("production_release_incomplete_html");
  }
  return { entry, preloads };
}

async function sampleLiveWebRelease(deps, origin, headSha) {
  const version = parseLiveBuildId(await deps.fetchText(origin + "/version.json"));
  if (version !== headSha) throw new ReleaseError("production_release_not_live", origin);
  // These are separate edge requests. A fresh version file can coexist with
  // a previous community shell, even when both use the production backend.
  const paths = origin === PRODUCTION_AUTHORITY.productionOrigin
    ? ["/", "/c/polynet", "/c/polynet?utm_source=release-smoke"] : ["/"];
  const [shell, ...others] = await Promise.all(paths.map(async path =>
    entryAssets(await deps.fetchText(origin + path))));
  const signature = JSON.stringify(shell);
  if (others.some(assets => JSON.stringify(assets) !== signature)) {
    throw new ReleaseError("production_release_mixed_assets", origin);
  }
  const script = await deps.fetchText(origin + shell.entry);
  if (!script.includes(headSha)) throw new ReleaseError("production_release_entry_mismatch", shell.entry);
  await Promise.all(shell.preloads.map(path => deps.fetchText(origin + path, "HEAD")));
  const expectedHost = new URL(PRODUCTION_AUTHORITY.convexUrl).host;
  if (!script.includes(expectedHost)) {
    const chunks = new Set(script.match(/assets\/[\w-]+\.js/g) ?? []);
    for (const chunk of [...chunks].slice(0, MAX_BUNDLE_CHUNKS_SCANNED)) {
      if ((await deps.fetchText(origin + "/" + chunk)).includes(expectedHost)) return signature;
    }
    throw new ReleaseError("production_release_backend_mismatch", origin);
  }
  return signature;
}

// One healthy response doesn't establish that the rollout has settled.
// Keep the existing polling budget and require consecutive matching samples.
export async function verifyLiveWebRelease(deps, headSha, secondOrigin = null) {
  const origins = [PRODUCTION_AUTHORITY.productionOrigin, ...(secondOrigin ? [secondOrigin] : [])];
  let previous = null;
  let matches = 0;
  let failure;
  for (let attempt = 0; attempt < LIVE_POLL_ATTEMPTS; attempt++) {
    try {
      const samples = await Promise.all(origins.map(origin => sampleLiveWebRelease(deps, origin, headSha)));
      if (samples.some(sample => sample !== samples[0])) throw new ReleaseError("production_release_mixed_origins");
      matches = samples[0] === previous ? matches + 1 : 1;
      previous = samples[0];
      if (matches === LIVE_REQUIRED_MATCHES) return;
      failure = undefined;
    } catch (error) {
      matches = 0;
      failure = error;
      deps.log?.({ stage: "waiting_for_web", attempt: attempt + 1, reason: error?.code ?? "fetch_failed" });
    }
    if (attempt + 1 < LIVE_POLL_ATTEMPTS) await deps.sleep(LIVE_POLL_INTERVAL_MS);
  }
  throw failure ?? new ReleaseError("production_release_unstable", headSha);
}

export async function fetchReleaseText(url, method = "GET") {
  const response = await fetch(url, {
    method, headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new ReleaseError("production_deploy_fetch_failed", response.status + " " + url);
  const path = new URL(url).pathname;
  const mime = response.headers.get("content-type") ?? "";
  if ((path.endsWith(".js") && !/javascript/i.test(mime)) ||
    (path.endsWith(".css") && !/^text\/css\b/i.test(mime))) {
    throw new ReleaseError("production_release_asset_type", path);
  }
  return method === "HEAD" ? "" : response.text();
}

export async function runCloudProductionDeploy(deps) {
  assertMainRef(deps.env);
  const { convexDeployKey, cloudflareApiToken, cloudflareAccountId } =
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
    await verifyLiveWebRelease(deps, headSha, distinctCloudflareOrigin);
    deps.log({ stage: "already_live", headSha });
    return {
      status: "already_live",
      headSha,
      cloudflareWorker: PRODUCTION_AUTHORITY.cloudflareWorkerName,
      cloudflareAgentWorker: PRODUCTION_AUTHORITY.cloudflareAgentWorkerName,
    };
  }

  const baseEnv = {
    ...deps.env,
    CONVEX_DEPLOY_KEY: convexDeployKey,
    CLOUDFLARE_API_TOKEN: cloudflareApiToken,
    CLOUDFLARE_ACCOUNT_ID: cloudflareAccountId,
  };
  const wranglerArgs = (...args) => [...WRANGLER_CLI, ...args];

  // 1. Preflight: verify Cloudflare Worker secrets, Convex forbidden env,
  // and build/typecheck Cloudflare Workers + web bundle.
  const cloudflareSecretsPayload = parseWranglerJsonOutput(
    deps.capture(
      "npx",
      wranglerArgs("secret", "list", "--env", "production", "--format", "json"),
      baseEnv,
    ),
  );
  assertRequiredCloudflareSecrets(cloudflareSecretsPayload);

  const cloudflareAgentSecretsPayload = parseWranglerJsonOutput(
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
  deps.log({ stage: "preflight", headSha });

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

  // 5. Verify the public entry, handoff assets and live backend together.
  await verifyLiveWebRelease(deps, headSha, distinctCloudflareOrigin);

  deps.log({
    stage: "live_verified",
    headSha,
    cloudflareWorker: PRODUCTION_AUTHORITY.cloudflareWorkerName,
    cloudflareAgentWorker: PRODUCTION_AUTHORITY.cloudflareAgentWorkerName,
  });
  return {
    status: "released",
    headSha,
    cloudflareWorker: PRODUCTION_AUTHORITY.cloudflareWorkerName,
    cloudflareAgentWorker: PRODUCTION_AUTHORITY.cloudflareAgentWorkerName,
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
    fetchText: fetchReleaseText,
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
        `- **Cloudflare Agent Worker:** \`${result.cloudflareAgentWorker}\``,
        `- **Cloudflare Web Worker:** \`${result.cloudflareWorker}\``,
        `- **Backend:** \`${PRODUCTION_AUTHORITY.convexDeployment}\``,
      ].join("\n");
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
