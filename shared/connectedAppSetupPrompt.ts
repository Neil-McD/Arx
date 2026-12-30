import { BROWSER_APP_SETUP, SELLER_SETUP } from "./connectedAppSdk";
// One door: the single prompt builder for an already-registered connected app
// (either a zero-secret public browser world or a confidential server app).
// Points the coding agent at the live Markdown docs instead of pasting hundreds
// of lines of guide text inline, and never includes secrets.

export type SetupPromptTier = { key: string; name: string; grants: string[] };
export type SetupPromptMilestone = { key: string; label: string; stageName: string };

const quote = (text: string) => '`' + text + '`';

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

// Only decorate a URL provided by the current admission read. A tier in the
// grant inventory does not mean there is a corresponding checkout.
export function buildCommunityPlanCheckoutUrl(args: { checkoutUrl: string; appId?: string | null }): string {
  const url = new URL(args.checkoutUrl);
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

${BROWSER_APP_SETUP}
Read /communities/${communitySlug}/builder/plans.json before showing purchase options.
${SELLER_SETUP}
Use connect({ community: "${communitySlug}", apiOrigin: "${apiOrigin}", redirectUri: "${primaryRedirect}" }) from @polynet/app-sdk/browser. Request only the scopes this site uses. Start Guide turns only on explicit user action.

Rules:
- Use \`credentials: "omit"\`, tab-scoped \`sessionStorage\` or memory only (never \`localStorage\`), and \`Idempotency-Key\` on writes.
- If this site sends a Content-Security-Policy header, include \`${apiOrigin}\` in \`connect-src\`.
- Never invent a server-side auth proxy or ask for a \`POLYNET_APP_SECRET\`.
`;
  }

  const plans = args.tiers.length
    ? args.tiers.map(tier => "- " + tier.name + ": tier key " + quote(tier.key) + "; grants " +
        ["community", ...tier.grants].map(quote).join(", ")).join("\n")
    : "- Check the live grants before enabling any paid features.";

  const redirectUrls = (args.redirectUrls ?? []).filter(Boolean);
  const milestonesSection = formatPromptMilestonesSection({
    appName: args.appName,
    apiOrigin,
    milestones: args.milestones,
  });

  return `Connect this backend app ("${args.appName}") to the "${args.communityName}" Polynet community.

Read the live Markdown guide first: ${webOrigin}/docs/guides/connect-your-app.md (or via MCP: \`polynet_read /docs/guides/connect-your-app.md\`, plus \`/communities/${communitySlug}/builder/plans.json\` and \`/communities/${communitySlug}/builder/apps.json\`).

${SELLER_SETUP}
Use the verified email and granted rights for access. For independent PolyNet purchases check GET ${apiOrigin}/apps/v1/access?email=<verified_email>&source=polynet, verify source and app_id and honor access_until_ms. Never report them as app sales. Keep existing login or use the registered OAuth 2.1 sign-in with PKCE if this app needs it.

Values for this community:
- POLYNET_API_ORIGIN = ${apiOrigin}
- App: ${args.appName} (${args.appId})
- Community link: ${args.communityUrl ?? "(shown under Your app in Polynet)"}
${redirectUrls.length ? `- Registered sign-in callbacks:\n${redirectUrls.map((url) => `  - ${url}`).join("\n")}\n` : ""}${args.hasAppLink ? "- Polynet already links members to this app from the community's left column (tagged with `polynet_community`).\n" : "- Polynet doesn't link to this app yet: I'll set its address under Your app.\n"}- POLYNET_APP_SECRET: Use the existing secret store and process.env. If missing, use the server setup guide. Never expose it to a browser and never hard-code, log or commit it.
${args.hasWebhook ? "- POLYNET_WEBHOOK_SECRET: same, for Standard Webhooks verification (`webhook-id`, `webhook-timestamp`, `webhook-signature` using base64-decoded `whsec_` bytes).\n" : ""}
Plans (gate strictly on \`grants\`, never hardcoded tier keys):
${plans}

Integration checklist:
1. Report only purchases owned by this app through POST ${apiOrigin}/apps/v1/sales. Send verified email, active, occurred_at_ms and the named tier when active. Omit the tier for a base membership. Keep the original event time on retries. Preserve independent rights when one ends. Do not charge anyone or change prices.
2. ${args.hasWebhook ? "**Standard Webhooks receiver:** verify signatures and refresh cached access on `access.changed` (without locking out mid-flight); optionally ingest `member.joined`, `member.activated`, `member.retained_30d`, `member.retained_90d`, `member.saved`, and `member.churned`." : "(Optional) If a webhook URL is added later, verify Standard Webhooks signatures to refresh access on `access.changed` and optionally ingest member outcome events."}
3. **Link to the community:** inspect this app's screens and propose the best placements before adding links.
4. **Milestones & daily active ping:**
   ${milestonesSection}
5. **Verify live connection:** run \`GET ${apiOrigin}/apps/v1/doctor\` from your backend with \`Authorization: Bearer \${POLYNET_APP_SECRET}\` and confirm \`app_id\`, checkout, plans and webhook readiness. Add unit tests covering sales reporting, grant checks, and failure handling.
`;
}
