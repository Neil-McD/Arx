# `@polynet/app-sdk`

Zero-dependency TypeScript clients for a founder’s own website or app.
PolyNet manages sign-in, membership and live access checks.

```sh
npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.3.1.tgz
```

## Put a page on your own domain

For a simple link use `checkout.join_url` or an exact native offer’s `checkout_url`
from `/communities/<slug>/builder/plans.json` in PolyNet MCP. No registration needed.

For a signed-in return, use `polynet_connect_app` with your existing community,
`client_kind: "public"`, exact HTTPS origin and `redirect_paths: ["/"]`.
Your site handles hosting and HTTPS. Serve the callback directly on the same
origin. Preview locally with `createMockBrowserClient()`. Keep a copied
one-time setup for the final domain. Registration alone does not add the
website to member navigation. Add an app address in Settings if needed.

**Plain HTML** — Copy `index.html`, `landing.css`, `landing.js` and `dist/`
from this package into an empty site folder. Replace `YOUR-SLUG` in
`landing.js` and serve at the registered origin. No build step required.

**Existing site** — Call `app.ready()` once on both the landing page and callback.
Wire these actions to your own controls. The included `landing.js` is a working
example with a retry path.

```ts
import { connect, type PublicAppAdmissionPlan } from "@polynet/app-sdk/browser";

const app = connect({ community: "my-club", scopes: ["member:read"] });
const state = await app.ready();

if (state.status === "guest") {
  const offers = state.config.admission.plans;
  // Display offer.title, price and billing_period for each available offer.
  // The purchase button calls choose(offer) only after a click.
  const choose = (offer: PublicAppAdmissionPlan) =>
    app.join({ plan: offer.key, billingPeriod: offer.billing_period });
  // Call app.signIn() for free joins, requests and returning members.
}
if (state.status === "member") {
  const access = state.me.access;
  // Gate restricted features on the live access.grants returned by PolyNet.
}
```

`app.join` checks the current public offer and opens its confirmation page
before sign-in. The base key is `member`. Select a period when a key has
two prices. On `plan_unavailable` reload the options. Never substitute a
different plan. Outside Stripe and Whop purchases stay with the merchant.

On a deliberate join or sign-in the SDK forwards only `utm_source`,
`utm_medium`, `utm_campaign`, `utm_content` and valid `de_aid` / `de_cid`
UUIDs from the current page. Use `forwardCampaign: false` to disable this.
Keep personal data out of campaign tags. A canceled checkout can return
to the registered callback as `denied`, without a code or new membership.

The buyer pays, signs in and consents to your site. A local `returnTo` and
optional `continuation` (JSON up to 32 KiB) stay in this tab. A payment
redirect alone grants nothing. If the 30-minute handoff expires or the buyer
changes tabs, use `app.signIn()` with the purchase email to recover access.
Handle `denied`, `error` and `unconfigured` without charging again. Use
`member:write` or `guide:chat` only when needed.

- Auto-discovers your community's public browser app via `https://www.polynet.ai/apps/v1/public/config`.
- OAuth 2.1 PKCE S256 with exact registered-origin CORS (`credentials: "omit"`).
- 4-hour `pmem_` bearer token in tab-scoped `sessionStorage` or memory (never `localStorage`).
- Streams Guide replies over `fetch`-SSE (`guide.streamTurn`) with `Last-Event-ID` reconnect and polling fallback.
- Includes `createMockBrowserClient()` for deterministic local development and unit tests.

After `guide.answerApproval`, both `done` and `declined` describe the card decision.
Call `guide.streamTurn(answer.turn_id)` for the follow-up. On returning to a thread,
attach to its `active_turn_id` without starting another turn.

## Server Commerce & Webhooks Mode (`@polynet/app-sdk`)

Use one checkout provider for new memberships. Inspect `doctor.checkout`.
Only `checkout.plans` lists public Stripe Connect offers. For external Stripe
or Whop imports with `sync: "provider"`, leave the sales reporting to PolyNet.
A bound server with `sync: "connected_app"` must preflight each new buyer.
Use the expected terms from your own product configuration. Never accept
terms, identity or payment confirmation from an untrusted browser.

```ts
import { createPolynetApp, verifyPolynetWebhook } from "@polynet/app-sdk";

const polynet = createPolynetApp({
  appId: process.env.POLYNET_APP_ID!,
  appSecret: process.env.POLYNET_APP_SECRET!,
  apiOrigin: "https://www.polynet.ai",
});

// 1. Verify credentials, community, plans, and webhook status in one call:
const doctor = await polynet.connection.doctor();

// 2. Before a new external sale by the bound app, hold on any failure.
const terms = { tier: "builder", grants: ["studio:builder"], pod: "workshop" };
async function checkBuyer(verifiedEmail: string) {
  const result = await polynet.checkout.checkExternal(verifiedEmail, terms);
  if (result.status !== "clear") throw new Error("Hold purchase");
  // The merchant still prevents duplicates. This check reserves nothing.
}

// 3. Separately, after verified provider events, report current rights.
// Keep the original event time for duplicates, cancellation and restoration.
async function reportBuyer(email: string, active: boolean, occurred_at_ms: number) {
  return polynet.sales.report({ email, active, occurred_at_ms, ...(active && { tier: terms.tier }) });
}

// Preserve independent PolyNet purchases. Never report them back as app sales.
const purchase = await polynet.purchases.getPolynetPurchase("buyer@example.com");
if (purchase.allowed && purchase.grants.includes("studio:builder")) {
  // Honor the independent right through its verified access window.
}

// 4. Verify signed Standard Webhooks (Web Crypto — works on Node 22+, Workers, Edge):
const verified = await verifyPolynetWebhook({
  rawBody,
  headers: request.headers,
  signingSecret: process.env.POLYNET_WEBHOOK_SECRET!,
});
if (verified.ok && verified.event.type === "access.changed") {
  // Refresh cached access without locking out mid-flight.
}
```

## Guides & Docs

- Browser worlds & custom frontends: `https://www.polynet.ai/docs/guides/build-a-connected-member-app.md`
- One-Door SaaS & commerce apps: `https://www.polynet.ai/docs/guides/connect-your-app.md`
- Full LLM reference: `https://www.polynet.ai/llms.txt` and `https://www.polynet.ai/llms-full.txt`
