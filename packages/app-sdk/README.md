# `@polynet/app-sdk`

Zero-dependency TypeScript SDK (MIT licensed) for building custom web apps, interactive 3D/WebGL worlds, and One-Door SaaS integrations powered by PolyNet.

Install the versioned release with `npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.2.1.tgz`.

## Browser Mode (Zero Backend, Zero Secrets)

Add a button with `id="member-entry"` to the guest view. Restore the intended destination on return and keep any draft private until the member submits it.

```ts
import { connect, memberEntryLabel } from "@polynet/app-sdk/browser";

const city = connect({ community: "eon-city" });

// Discovers config, handles OAuth PKCE callback, restores tab session,
// and revalidates live authority via GET /apps/v1/member/me.
const state = await city.ready();

// Use one same-tab button for new and returning visitors. Don't open join_url first.
if (state.status === "guest" || state.status === "denied") {
  const button = document.querySelector<HTMLButtonElement>("#member-entry")!;
  button.textContent = memberEntryLabel(state.config.admission);
  button.onclick = async () => {
    button.disabled = true;
    try {
      await city.signIn(); // Optionally pass { continuation: { draft } } for private review on return.
    } catch {
      button.disabled = false;
      button.textContent = "Try signing in again";
    }
  };
}

if (state.status === "member") {
  const channels = await city.channels.list({ section: "shared" });
  // Only start Guide turns from an explicit user action (never on mount):
  async function askGuide(text: string) {
    if (!state.me.guide.available) return;
    const turn = await city.guide.sendTurn({
      text,
      surface_context: { location: "promenade" },
    });
    return await city.guide.streamTurn(turn.id, {
      onDelta: (_delta, fullText) => console.log(fullText),
    });
  }
}
```

- Auto-discovers your community's public browser app via `https://www.polynet.ai/apps/v1/public/config`.
- OAuth 2.1 PKCE S256 with exact registered-origin CORS (`credentials: "omit"`).
- 4-hour `pmem_` bearer token in tab-scoped `sessionStorage` or memory (never `localStorage`).
- Streams Guide replies over `fetch`-SSE (`guide.streamTurn`) with `Last-Event-ID` reconnect and polling fallback.
- Includes `createMockBrowserClient()` for deterministic local development and unit tests.

After `guide.answerApproval`, both `done` and `declined` describe the card decision.
Call `guide.streamTurn(answer.turn_id)` for the follow-up. On returning to a thread,
attach to its `active_turn_id` without starting another turn.

## Server Commerce & Webhooks Mode (`@polynet/app-sdk`)

For SaaS products and backends keeping their own sign-in & Stripe checkout (One Door):

```ts
import { createPolynetApp, verifyPolynetWebhook } from "@polynet/app-sdk";

const polynet = createPolynetApp({
  appId: process.env.POLYNET_APP_ID!,
  appSecret: process.env.POLYNET_APP_SECRET!,
  apiOrigin: "https://www.polynet.ai",
});

// 1. Verify credentials, community, plans, and webhook status in one call:
const doctor = await polynet.connection.doctor();

// 2. Report your own Stripe sale (0% PolyNet fee):
await polynet.sales.report({
  email: "buyer@example.com",
  active: true,
  tier: "setter",
  external_ref: "sub_123",
  occurred_at_ms: event.created * 1000, // Optional original Stripe event time, including on retries.
});

// Reports older than the last timestamp for this app and email return ignored_stale.
// 3. Check an independent PolyNet purchase (never echoes your own sales):
const purchase = await polynet.purchases.getPolynetPurchase("buyer@example.com");
if (purchase.allowed && purchase.grants.includes("de:setter")) {
  // Grant Setter plan (always check grants, never hardcoded tier keys).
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
