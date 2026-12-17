---
name: build-with-polynet
description: Build a custom browser world, frontend app, or One-Door SaaS integration backed by a PolyNet community. Use when connecting a website, static app, 3D world, or paid SaaS product to PolyNet via MCP, @polynet/app-sdk, OAuth PKCE, sales reporting, access grants, or Standard Webhooks.
---

# Build with PolyNet

Follow this workflow to connect any frontend world or backend SaaS product to a PolyNet community safely and deterministically.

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

## 3. Non-negotiable invariants

### For Browser Worlds (`client_kind: "public"`)
- Use `@polynet/app-sdk/browser` (`connect({ community })`, `await app.ready()`).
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

## 4. Verify before declaring done

- **Browser mode:** verify `GET https://www.polynet.ai/apps/v1/public/config?community=<slug>` with your `Origin` header returns `200` + matching `Access-Control-Allow-Origin`, while an unregistered origin returns `404` with no CORS header. Verify your site's CSP allows `https://www.polynet.ai`.
- **SaaS mode:** call `GET https://www.polynet.ai/apps/v1/doctor` (or `polynet.connection.doctor()`) from your backend to confirm `app_id`, `community.slug`, `plans`, and `webhook` status, and call `POST https://www.polynet.ai/apps/v1/doctor/test-event` (or `polynet.connection.sendTestWebhook()`) to verify your webhook signature handler end-to-end without buying. Add unit tests for sales reporting, grant-based plan mapping, renewal grace, webhook signature verification, and fail-closed outage handling.
