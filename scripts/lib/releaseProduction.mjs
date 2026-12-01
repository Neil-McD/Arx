// Production release authority and preflight guards for Polynet's cloud deploy
// pipeline (Convex backend + Cloudflare Workers polynet-agent & polynet-web).
// Production authority is pinned here and never read from local .env files.

export const PRODUCTION_AUTHORITY = Object.freeze({
  convexDeployment: "prod:wry-hawk-715",
  convexUrl: "https://wry-hawk-715.convex.cloud",
  convexSiteUrl: "https://wry-hawk-715.convex.site",
  cloudflareAccountId: "bf1c214e188ae1303c5ba9c51f1c348f",
  cloudflareWorkerName: "polynet-web",
  cloudflareAgentWorkerName: "polynet-agent",
  productionOrigin: "https://www.polynet.ai",
});

export const WRANGLER_CLI = Object.freeze(["--yes", "wrangler@4"]);

export const REQUIRED_CLOUDFLARE_PRODUCTION_SECRETS = Object.freeze([
  "ARX_AUTH_BRIDGE_SECRET",
  "ARX_SOURCE_URL_FETCHER_SECRET",
]);

export const REQUIRED_CLOUDFLARE_AGENT_PRODUCTION_SECRETS = Object.freeze([
  "ARX_AUTH_BRIDGE_SECRET",
  "OPENAI_API_KEY",
]);

export class ReleaseError extends Error {
  constructor(code, detail = null) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "ReleaseError";
    this.code = code;
  }
}

export function assertExactOriginMain(headSha, originMainSha) {
  if (!headSha || headSha !== originMainSha) {
    throw new ReleaseError(
      "production_release_requires_exact_origin_main",
      JSON.stringify({ headSha, originMainSha }),
    );
  }
}

export function assertRequiredCloudflareSecrets(
  payload,
  required = REQUIRED_CLOUDFLARE_PRODUCTION_SECRETS,
) {
  if (!Array.isArray(payload)) {
    throw new ReleaseError("production_release_cloudflare_secrets_unreadable");
  }
  const names = new Set(
    payload
      .map((row) => String(row?.name ?? "").trim())
      .filter(Boolean),
  );
  const missing = required.filter((key) => !names.has(key));
  if (missing.length) {
    throw new ReleaseError(
      "production_release_cloudflare_secrets_missing",
      missing.join(","),
    );
  }
}

export function parseLiveBuildId(versionJsonText) {
  try {
    const buildId = String(JSON.parse(versionJsonText)?.buildId ?? "").trim();
    return /^[0-9a-f]{40}$/.test(buildId) ? buildId : null;
  } catch {
    return null;
  }
}
