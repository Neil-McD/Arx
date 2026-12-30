---
name: build-with-polynet
description: Build a landing page on the founder’s domain, browser world, frontend app, or server integration backed by a PolyNet community. Use when connecting a website, static app, 3D world, or paid SaaS product to PolyNet via MCP, @polynet/app-sdk, OAuth PKCE, sales reporting, access grants, or Standard Webhooks.
---

# Build with PolyNet

Start with the founder’s desired outcome. For a link into PolyNet, read the builder’s `plans.json` and use `checkout.join_url` or a returned native `checkout_url`. Default to this path when the buyer stays on PolyNet. Skip the SDK and registration. Keep only supported UTM and DE tracking parameters on the link. Use the one-time setup on the final domain only. Preview locally with mock data.

For a signed-in return use a public app on the founder’s own domain. Verify the exact origin after redirects, HTTPS and callback on the founder’s host. Ask before changing DNS or billing. For server-side app sales use an authorized confidential app.

## 1. Choose the right mode (never mix both unnecessarily)

Inspect the target repository first and pick ONE mode:

| Mode | When to use | Client kind | Secrets | SDK / Endpoints |
|---|---|---|---|---|
| **Browser World / Custom Frontend** | Static site, Vite/React/Three.js/WebGL world, or custom member UI that uses PolyNet sign-in & community backend | `"public"` | **None** (never create `POLYNET_APP_SECRET`) | `@polynet/app-sdk/browser`, `GET /apps/v1/public/config`, PKCE S256, `GET/POST /apps/v1/member/*` |
| **One-Door SaaS / Paid Product** | Product with its own backend, login, and/or outside Stripe checkout that shares plans with a PolyNet community | `"confidential"` | `POLYNET_APP_SECRET` (server env only) + optional `POLYNET_WEBHOOK_SECRET` | `@polynet/app-sdk`, `POST /apps/v1/sales`, `GET /apps/v1/access?source=polynet`, `GET /apps/v1/doctor`, Standard Webhooks |

## 2. Read live docs & community state via PolyNet MCP first

With the official PolyNet MCP (`https://www.polynet.ai/runtime/mcp`):

1. Read the canonical guide for your mode:
   - Browser mode: `polynet_read` `/docs/guides/build-a-connected-member-app.md` (or fetch `https://www.polynet.ai/docs/guides/build-a-connected-member-app.md`)
   - SaaS mode: `polynet_read` `/docs/guides/connect-your-app.md` (or fetch `https://www.polynet.ai/docs/guides/connect-your-app.md`)
2. Inspect the community's live plans, existing apps, and managed characters:
   - `polynet_read` `/communities/<slug>/builder/plans.json`
   - `polynet_read` `/communities/<slug>/builder/apps.json`
   - `polynet_read` `/communities/<slug>/builder/characters.json`
   - `polynet_read` `/communities/<slug>/builder/community.json`
3. Register or verify the connection using `polynet_connect_app` (and optionally define named world characters via `polynet_save_character`, which members list with `app.characters.list()` and talk to via `app.guide.sendTurn({ text, character })`):
   - **Browser mode:** `client_kind: "public"`, exact HTTPS `origin`, and `redirect_paths` (e.g. `["/"]`).
   - **SaaS mode:** `client_kind: "confidential"`, exact HTTPS `origin`, optional `launch_path`. Omit `secret_sha256` first to check for an existing connection. If `needs_credential`, generate `psk_` + 24 random bytes (lowercase hex) inside a single secret-manager script, store it as `POLYNET_APP_SECRET`, and pass only its lowercase SHA-256 hex digest as `secret_sha256`. Never print, log, or commit `psk_` or `whsec_` values.

## 3. Read the seller before building payment buttons

- Read `checkout.status` and `checkout.provider` in `plans.json` or `GET /apps/v1/doctor`. Use one provider for new purchases. Preserve all independent rights and existing subscriptions.
- `native` — Use only `checkout.plans` or the browser’s `admission.plans`. Tier inventory is not a list of sale links.
- `external` — Use the merchant’s verified checkout. For `sync: "provider"` let PolyNet import outside Stripe or Whop purchases. For `sync: "connected_app"` require the authorized backend to call `checkout.checkExternal(verifiedEmail, expectedTerms)` before payment. Only `clear` with the right app, tier, grants and pod may proceed. Report verified access via `sales.report` with original `occurred_at_ms` for every change including retries and cancellations. Never report a provider import.
- `app_approval` — preserve the existing private approval flow. Hide purchase buttons on `none`, `paused`, unavailable sync, errors or unknown states. Never infer checkout from a referral tag.

## 4. Non-negotiable invariants

### For Browser Worlds (`client_kind: "public"`)
- Install with `npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.3.1.tgz`. For an empty project copy `index.html`, `landing.js`, `landing.css` and `dist/` from the package into the site root, replace `YOUR-SLUG` in `landing.js` and serve the callback at `/`.
- Use `@polynet/app-sdk/browser` and call `await app.ready()` on the page and callback. Ask for the fewest scopes needed. For free joins, approval and returning members use `app.signIn()`. Render the current offer’s title, price and period. On click use `app.join({ plan: offer.key, billingPeriod: offer.billing_period })` in the same tab. Verify `state.status === "member"` and `state.me.access.grants` before showing member features. Keep drafts private.
- Always send `credentials: "omit"`; store 4-hour `pmem_` tokens in tab-scoped `sessionStorage` or memory only (never `localStorage` or cookies).
- Include `https://www.polynet.ai` in your site's CSP `connect-src` header if a CSP is set.
- Start Community Guide turns (`guide.sendTurn` + `guide.streamTurn`) ONLY from an explicit user action — never automatically on page load.
- For change feeds (`changes.list`), retain `next_cursor` even when `has_more` is `false`, deduplicate by `change.id`, and do a full refresh when `reset_required` is `true`.

### For One-Door SaaS (`client_kind: "confidential"`)
- **Gate strictly on `grants`** (e.g. `grants.includes("de:setter")`), never hardcoded `tier.key` strings.
- **Prevent echo loops:** when granting access in your SaaS for a PolyNet-bought subscription, ALWAYS call `GET /apps/v1/access?email=<verified_email>&source=polynet` (or `polynet.purchases.getPolynetPurchase(email)`) and verify `source === "polynet"` and `app_id === expectedAppId`. Never report a PolyNet-sourced purchase back to `POST /apps/v1/sales`.
- **Trust `access_until_ms` for renewal grace:** `GET /apps/v1/access?source=polynet` returns `access_until_ms` computed by Polynet (48-hour renewal webhook grace when `cancel_at_period_end === false`, zero grace when `true`). Schedule renewal checks *after* `period_end_ms` (e.g. +1h) and never stop retrying permanently on outages.
- **Event-driven webhooks (no 24/7 polling, no flicker):** verify Standard Webhooks signatures (`verifyPolynetWebhook` using base64-decoded `whsec_` bytes and ±5m timestamp check). On `access.changed`, trigger an immediate async re-read while keeping cached access live until the re-read finishes (capped at 15 minutes if the refresh fails so revocations never linger 24h). Use a daily safety-net recheck rather than minute-by-minute polling.
- **Never change prices, charge real cards, or enroll users in bulk** without explicit owner approval.

## 5. Verify before declaring done

- **Browser mode:** verify `GET https://www.polynet.ai/apps/v1/public/config?community=<slug>` with your `Origin` header returns `200` + matching `Access-Control-Allow-Origin`, while an unregistered origin returns `404` with no CORS header. Verify your site's CSP allows `https://www.polynet.ai`. Test a chosen plan and period, cancellation, stale offers, closed checkout, sign-in and verified return with synthetic buyers.
- **SaaS mode:** call `GET https://www.polynet.ai/apps/v1/doctor` (or `polynet.connection.doctor()`) from your backend to confirm `app_id`, `community.slug`, `checkout`, `plans` and `webhook` status. In an authorized test environment call `POST https://www.polynet.ai/apps/v1/doctor/test-event` (or `polynet.connection.sendTestWebhook()`) to verify your webhook signature handler end-to-end without buying. Add unit tests for sales reporting, grant-based plan mapping, renewal grace, webhook signature verification, and fail-closed outage handling.
