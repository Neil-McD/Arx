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
  return `Connect the app in this repository to my existing Polynet community "${community}". Do the setup and verification for me with the access I have already authorized. Reuse what works. Do not change prices, remove or replace credentials, create another community, charge anyone, message members or enroll existing customers in bulk.

Use the official Polynet MCP at ${setup.endpointUrl}. Reuse an authenticated connection, or connect it to this harness. If sign-in is needed, open it for me and keep working on independent steps. Check that the signed-in account manages this exact community. The setup reference lasts one hour and only works for my own account.

1. Inspect the repo and deployed configuration, and read /communities/${community}/builder/plans.json and /communities/${community}/builder/apps.json via polynet_read. Identify the canonical HTTPS origin, app name, sign-in, real source of paid access and secret store. Infer the right path below. Ask only about genuinely ambiguous product decisions or missing authority. Never assume a plan grants paid access without evidence.
2. Call polynet_connect_app with these fixed fields ${target}, plus origin and name. Do not run both paths.
• Website or interactive world using Polynet sign-in only — use client_kind "public" and the exact redirect_paths needed. Install with npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.2.1.tgz. Use one same-tab memberEntryLabel + signIn action for new and returning members. Never send guests to a separate join tab. Wire the returned browser snippet using @polynet/app-sdk/browser. No server key. Follow ${base}/docs/guides/build-a-connected-member-app.md (or polynet_read /docs/guides/build-a-connected-member-app.md).
• Product with its own backend that grants or verifies membership — keep its login and checkout. Use client_kind "confidential" with launch_path set to the member-facing app path. Omit redirect_paths unless this product actually needs Sign in with Polynet. First omit secret_sha256. If status is "existing", reuse it unchanged. If "needs_credential", check the target secret store first. Generate a fresh "psk_" plus 24 cryptographically random bytes as lowercase hex inside a single trusted backend script only if no key exists. Store the full key as POLYNET_APP_SECRET with the authenticated secret manager via private stdin or SDK. Compute lowercase SHA-256 hex of the exact full key, including prefix and no newline. Return only the fingerprint from the script. Repeat the same MCP call with secret_sha256 set to that fingerprint. Never put a key in arguments, prompts, URLs, logs, browser code or source control. Save the public app_id and api_origin in existing config. If a credential already exists, verify the binding first. Resume an interrupted installation only using its own saved key. Never overwrite a mismatch.
3. For a server app, use the returned member_url for Open community. Only when the product grants community access, on a deliberate first visit by an eligible verified buyer, report {email, active:true, tier} (omit tier for the base membership) from the server to POST ${base}/apps/v1/sales with the bearer credential. Recheck authoritative access on changes and at expiry, retry safely, and withdraw only this app’s grant when the last qualifying plan ends. Do not start a second checkout.
For a product bundle, preserve both native sales channels. Inspect /communities/${community}/builder/plans.json and match plan keys to named grants (always gate on grants, never hardcoded tier keys). On the product server also read GET ${base}/apps/v1/access?email=<verified_email>&source=polynet for Polynet buyers. Require source "polynet", the expected app_id, and the matching plan grant, and trust access_until_ms as the authoritative access window. Bind one purchase to one verified owner, honor the higher independently entitled plan through the existing access check, and manage each subscription where bought. A membership or a return link alone proves no payment. Never report Polynet purchases back as outside sales. Flag missing plans for approval. For detailed API semantics see ${base}/docs/guides/connect-your-app.md (or polynet_read /docs/guides/connect-your-app.md).
4. If your tool catalog lacks this command, use my authenticated browser at ${base}/c/${community}/settings/app. Reuse an existing matching app. Open “Show options”. For a new server app use “Finish agent setup” with the same public JSON fields and fingerprint. Read the app ID and “Open member link” URL under Manage. For a browser app use the web app form. Never ask me to copy a secret.
5. Run local checks for signed-out, wrong account, eligible, repeat and expired access. Deploy within the repo’s release rules and my authorization. For server setup, verify GET ${base}/apps/v1/doctor (and POST ${base}/apps/v1/doctor/test-event if a webhook is configured) from the backend with the bearer credential and compare app_id, plans, and webhook status. Verify each checkout grants the right software plan and community membership in isolated tests, including cancellation while the other purchase remains. Verify both navigation directions. A working link alone is incomplete. Report my live links, what you actually verified and any remaining blocker. Never test by buying something or giving real people access.`;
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
