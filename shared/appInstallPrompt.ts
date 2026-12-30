import { buildPolynetMcpSetupForOrigin } from "./polynetMcpSetup";

export type AppInstall = {
  community: string;
  origin: string;
  setup_id: string;
  name?: string;
  launch_path?: string;
  redirect_paths?: string[];
  secret_sha256: string;
};

// Include no user prose, credentials, API key hints, or member data. The ID
// correlates one Studio gesture with the same authenticated builder in MCP.
export function buildAppInstallPrompt(input: { webOrigin: string; community: string; requestId: string }) {
  const { community, requestId } = input;
  // Existing handles can be longer than the limit on new names in Studio.
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(community) ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId))
    throw new Error("invalid_install_context");
  const setup = buildPolynetMcpSetupForOrigin(input.webOrigin);
  const base = new URL(setup.endpointUrl).origin;
  const target = JSON.stringify({ community, setup_id: requestId, create_if_missing: false });
  return `Connect this project to my existing PolyNet community "${community}". Use the official MCP at ${setup.endpointUrl}. Verify I manage this community. Read /communities/${community}/builder/plans.json and /communities/${community}/builder/apps.json. Keep my hosting and domain. Don’t change DNS, billing, prices, credentials or existing access. Don’t charge, enroll or message anyone.

Choose the simplest path.
1. For a landing page, default to a normal link. Use checkout.join_url for entry or an exact checkout.plans[].checkout_url for a native offer. Preserve supported UTM and DE campaign tags. No app or SDK is needed. Use only a verified seller link for external payments. Hide paid actions when unavailable. Never sell from the tier inventory.
2. If the website needs signed-in members, follow ${base}/docs/guides/build-a-connected-member-app.md. Use client_kind "public" with member:read. Use app.signIn() for entry and app.join({ plan: offer.key, billingPeriod: offer.billing_period }) for live native offers. Check grants on return. Keep secrets out of the browser.
3. For a product with its own backend, follow ${base}/docs/guides/connect-your-app.md. Use client_kind "confidential". Keep login and checkout. Reuse the secret store, send only the fingerprint for a new key, and verify GET ${base}/apps/v1/doctor. Only the bound seller calls checkout.checkExternal before billing and reports sales with original occurred_at_ms. Never report imported or PolyNet purchases.

Only if an app is needed, reuse a matching connection or call polynet_connect_app with ${target}, name and final HTTPS origin. One setup covers one app for an hour. Use mock data locally. Never spend this setup on localhost, a preview or a second origin. If the tool is missing, use ${base}/c/${community}/settings/app in my authorized browser.

Verify the chosen path, including mobile, cancellation, delayed access and retries with isolated test data. Deploy only within my authorization. Report the working link, what you tested and any blocker.`;
}

// Only public setup fields can cross from an agent back into Studio.
export function readAppInstall(input: string, community: string): AppInstall | null {
  if (!input || input.length > 5000 || /psk_|whsec_/i.test(input)) return null;
  try {
    const value = JSON.parse(input);
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        value.community !== community || value.create_if_missing ||
        (value.client_kind !== undefined && value.client_kind !== "confidential") ||
        typeof value.origin !== "string" || new URL(value.origin).origin !== value.origin ||
        !value.origin.startsWith("https://") || typeof value.setup_id !== "string" ||
        !/^[a-f0-9-]{36}$/.test(value.setup_id) || typeof value.secret_sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(value.secret_sha256) ||
        (value.name !== undefined && typeof value.name !== "string") ||
        (value.launch_path !== undefined && typeof value.launch_path !== "string") ||
        (value.redirect_paths !== undefined && (!Array.isArray(value.redirect_paths) ||
          !value.redirect_paths.every((path: unknown) => typeof path === "string")))) return null;
    const { origin, setup_id, secret_sha256, name, launch_path, redirect_paths } = value;
    const args = { community, origin, setup_id, secret_sha256, name, launch_path, redirect_paths };
    return /psk_|whsec_/i.test(JSON.stringify(args)) ? null : args;
  } catch {
    return null;
  }
}
