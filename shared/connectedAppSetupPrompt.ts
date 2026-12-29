// One door: the single prompt builder for an already-registered connected app
// (either a zero-secret public browser world or a confidential server app).
// Points the coding agent at the live Markdown docs instead of pasting hundreds
// of lines of guide text inline, and never includes secrets.

export type SetupPromptTier = { key: string; name: string; grants: string[] };
export type SetupPromptMilestone = { key: string; label: string; stageName: string };

function formatPromptMilestonesSection(args: {
  appName: string;
  apiOrigin: string;
  milestones?: SetupPromptMilestone[];
}): string {
  const endpoint = `${args.apiOrigin.replace(/\/+$/, "")}/apps/v1/milestones`;
  const list = (args.milestones ?? []).filter((item) => item.key.trim() && item.label.trim());
  const configuredBlock = list.length
    ? `Configured Member Board checkpoints for "${args.appName}" (use these exact \`milestone\` keys):\n${list
        .map((item) => `- \`${item.key}\` — ${item.label} (Stage: ${item.stageName})`)
        .join("\n")}`
    : `No custom app checkpoints are configured on the Member Board yet. Suggest 2–3 snake_case \`milestone\` keys for key activation moments and confirm before wiring them.`;

  return `${configuredBlock}
   - Endpoint (server-to-server, \`Authorization: Bearer \${POLYNET_APP_SECRET}\`): \`POST ${endpoint}\`
   - Identify the member with their verified \`email\` (or \`user_id\` \`pusr_...\` when using Sign in with Polynet).
   - Milestone / win: \`{ "email": "member@example.com", "milestone": "<key>", "label": "<human label>", "outcome": "<optional win summary>", "idempotency_key": "<unique-event-id>" }\`
   - Daily active ping (deduplicated to at most one write per UTC day): \`{ "email": "member@example.com", "active": true }\`
   - Non-blocking & fail-safe: fire-and-forget with a ~5s timeout; never block user actions if Polynet is unreachable.`;
}

export function buildCommunityPlanCheckoutUrl(args: {
  communityUrl: string;
  tierKey?: string | null;
  appId?: string | null;
}): string {
  const url = new URL(args.communityUrl);
  const tierKey = args.tierKey?.trim();
  if (tierKey && tierKey !== "member") {
    url.searchParams.set("plan", tierKey);
  }
  const appId = args.appId?.trim();
  if (appId) {
    url.searchParams.set("app", appId);
  }
  return url.toString();
}

export function buildConnectedAppSetupPrompt(args: {
  clientKind?: "public" | "confidential";
  communityName: string;
  communitySlug?: string | null;
  appName: string;
  appId: string;
  apiOrigin: string;
  appOrigin?: string | null;
  origin?: string | null;
  redirectUrls?: string[];
  hasWebhook: boolean;
  tiers: SetupPromptTier[];
  milestones?: SetupPromptMilestone[];
  communityUrl?: string | null;
  hasAppLink?: boolean;
}): string {
  const apiOrigin = args.apiOrigin.replace(/\/+$/, "");
  const webOrigin = (args.appOrigin?.trim() || apiOrigin).replace(/\/+$/, "");
  const communitySlug = args.communitySlug?.trim() || "<your-community-slug>";

  if (args.clientKind === "public") {
    const allowedOrigin = (args.origin?.trim() || "https://your-app.com").replace(/\/+$/, "");
    const redirectUrls = (args.redirectUrls ?? []).filter(Boolean);
    const primaryRedirect = redirectUrls[0] || `${allowedOrigin}/`;
    const callbacks = (redirectUrls.length ? redirectUrls : [primaryRedirect])
      .map((url) => `- ${url}`)
      .join("\n");
    return `Connect this frontend app or interactive world ("${args.appName}") directly to the "${args.communityName}" Polynet community using \`@polynet/app-sdk/browser\` (zero-secret public browser PKCE — no app secret, no backend auth proxy, no cookies).

Read the live Markdown guide first: ${webOrigin}/docs/guides/build-a-connected-member-app.md (or via MCP: \`polynet_read /docs/guides/build-a-connected-member-app.md\`).

Values for this app:
- Community slug: \`${communitySlug}\`
- Public client ID: \`${args.appId}\`
- Allowed origin: \`${allowedOrigin}\`
- Polynet API origin: \`${apiOrigin}\`
- Primary sign-in callback: \`${primaryRedirect}\`
${args.communityUrl ? `- Community page: ${args.communityUrl}\n` : ""}
Registered callback URLs:
${callbacks}

Install with npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.2.1.tgz. Add a button with id="member-entry".
Quickstart (\`@polynet/app-sdk/browser\`):
\`\`\`ts
import { connect, memberEntryLabel } from "@polynet/app-sdk/browser";

const app = connect({
  community: "${communitySlug}",
  apiOrigin: "${apiOrigin}",
  redirectUri: "${primaryRedirect}",
});

const state = await app.ready();
// Use one same-tab button for new and returning visitors. Don't open join_url first.
if (state.status === "guest" || state.status === "denied") {
  const button = document.querySelector<HTMLButtonElement>("#member-entry")!;
  button.textContent = memberEntryLabel(state.config.admission);
  button.onclick = async () => {
    button.disabled = true;
    try {
      await app.signIn(); // Optionally pass { continuation: { draft } } for private review on return.
    } catch {
      button.disabled = false;
      button.textContent = "Try signing in again";
    }
  };
}
if (state.status === "member") {
  const channels = await app.channels.list({ section: "shared" });
  // Trigger Guide turns only on explicit user action (never on initial page load).
}
\`\`\`

Rules:
- Use \`credentials: "omit"\`, tab-scoped \`sessionStorage\` or memory only (never \`localStorage\`), and \`Idempotency-Key\` on writes.
- If this site sends a Content-Security-Policy header, include \`${apiOrigin}\` in \`connect-src\`.
- Never invent a server-side auth proxy or ask for a \`POLYNET_APP_SECRET\`.
`;
  }

  const plans = args.tiers.length
    ? args.tiers
        .map((tier) => {
          const checkoutLink = args.communityUrl
            ? ` -> Polynet checkout link: ${buildCommunityPlanCheckoutUrl({
                communityUrl: args.communityUrl,
                tierKey: tier.key,
                appId: args.appId,
              })}`
            : "";
          return `- ${tier.name}: tier key \`${tier.key}\`${tier.key === "member" ? " (base membership: omit \`tier\` on POST /apps/v1/sales)" : ""}; grants ${["community", ...tier.grants].map((grant) => `\`${grant}\``).join(", ")}${checkoutLink}`;
        })
        .join("\n")
    : `- (No plans named yet: everyone holds the base membership \`member\` and grant \`community\`.${args.communityUrl ? ` Polynet join/checkout link: ${buildCommunityPlanCheckoutUrl({ communityUrl: args.communityUrl, appId: args.appId })}` : ""})`;

  const redirectUrls = (args.redirectUrls ?? []).filter(Boolean);
  const milestonesSection = formatPromptMilestonesSection({
    appName: args.appName,
    apiOrigin,
    milestones: args.milestones,
  });

  return `Connect this backend app ("${args.appName}") to the "${args.communityName}" Polynet community.

Read the live Markdown guide first: ${webOrigin}/docs/guides/connect-your-app.md (or via MCP: \`polynet_read /docs/guides/connect-your-app.md\`, plus \`/communities/${communitySlug}/builder/plans.json\` and \`/communities/${communitySlug}/builder/apps.json\`).

Choose the right mode after inspecting this repository:
- **Keep your own sign-in & Stripe (One Door):** your own checkout stays 0% Polynet fee (report to \`POST ${apiOrigin}/apps/v1/sales\` with optional \`attribution\` & \`revenue\`); Polynet-originated visitors (\`?polynet_community=${communitySlug}\`) or Polynet buyers use Polynet checkout (2.9% fee). Verify Polynet-bought bundles with \`GET ${apiOrigin}/apps/v1/access?email=<verified_email>&source=polynet\` and gate strictly on \`grants\` (never hardcoded tier keys).
- **Or use Polynet as the single sign-in & checkout gate:** wire OAuth 2.1 + PKCE S256 via \`${webOrigin}/oauth/authorize\` and \`POST ${apiOrigin}/apps/v1/oauth/token\`, and gate features server-side on \`GET ${apiOrigin}/apps/v1/access?email=<verified_email>\`.

Values for this community:
- POLYNET_API_ORIGIN = ${apiOrigin}
- App: ${args.appName} (${args.appId})
- Community link: ${args.communityUrl ?? "(shown under Your app in Polynet)"}
${redirectUrls.length ? `- Registered sign-in callbacks:\n${redirectUrls.map((url) => `  - ${url}`).join("\n")}\n` : ""}${args.hasAppLink ? "- Polynet already links members to this app from the community's left column (tagged with `polynet_community`).\n" : "- Polynet doesn't link to this app yet: I'll set its address under Your app.\n"}- POLYNET_APP_SECRET: I will set this myself in the server environment. Read it from process.env; never hard-code, log or commit it, and never expose it to browser code.
${args.hasWebhook ? "- POLYNET_WEBHOOK_SECRET: same, for Standard Webhooks verification (`webhook-id`, `webhook-timestamp`, `webhook-signature` using base64-decoded `whsec_` bytes).\n" : ""}
Plans (gate strictly on \`grants\`, never hardcoded tier keys):
${plans}

Integration checklist:
1. **Access & sales sync:** wire \`POST ${apiOrigin}/apps/v1/sales\` and/or \`GET ${apiOrigin}/apps/v1/access\` (use \`source=polynet\` for bundle purchases so you never echo your own sale back). Preserve renewal grace and fail closed when Polynet is unreachable.
2. ${args.hasWebhook ? "**Standard Webhooks receiver:** verify signatures and refresh cached access on `access.changed` (without locking out mid-flight); optionally ingest `member.joined`, `member.activated`, `member.retained_30d`, `member.retained_90d`, `member.saved`, and `member.churned`." : "(Optional) If a webhook URL is added later, verify Standard Webhooks signatures to refresh access on `access.changed` and optionally ingest member outcome events."}
3. **Link to the community:** inspect this app's screens and propose the best placements before adding links.
4. **Milestones & daily active ping:**
   ${milestonesSection}
5. **Verify live connection:** run \`GET ${apiOrigin}/apps/v1/doctor\` from your backend with \`Authorization: Bearer \${POLYNET_APP_SECRET}\` and confirm \`app_id\`, plans, and webhook readiness. Add unit tests covering sales reporting, grant checks, and failure handling.
`;
}
