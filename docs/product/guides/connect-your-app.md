---
id: product.guide.connect_your_app
title: Connect Your App
audience: builder, llm
status: alpha-current
last_verified: 2026-12-30
---

# Connect Your App

Choose what a purchase unlocks.

- **Your product includes the community.** [Report qualifying purchases](#1-report-your-own-sales) and keep renewals and cancellations in sync.
- **Your community includes the product.** [Verify a paid membership](#verify-a-paid-membership) on your server before unlocking a feature.
- **One purchase covers both.** [Honor existing purchases](#honor-existing-purchases-of-a-shared-bundle) from either source. Choose one checkout for new sales.

For a website on your own domain, use the [browser SDK guide](build-a-connected-member-app.md).

## Set up with one prompt

In your community, open **Settings → Your app → Copy setup prompt**. Paste it
into the coding agent that has your project open. During community creation
you can also choose **Connect your product → Copy app prompt**.

Your agent checks how the app signs people in and who handles payments.
It reuses an existing connection. For a website that uses PolyNet sign-in
it registers the exact site address. For a product that reports paid access,
it keeps the key on your server and sends PolyNet only its fingerprint.
You may need to sign in if your agent lacks access to PolyNet or your host.

The prompt can connect one new app for one hour. It works only for the
same signed-in manager and community. Copying again replaces the previous
request. The agent can give the app permission to grant and end its own
memberships. Keep the prompt in your own project. Never paste a server key
into a chat.

If the agent lacks the latest PolyNet tool, it can use **Show options →
Finish agent setup** in your signed-in browser. Accept only the public
connection details generated in your own project. Check the app address.
For a fully manual connection, use **Show options → Connect an app**.

## For coding agents

Use the authenticated `polynet_connect_app` tool at `https://www.polynet.ai/runtime/mcp`.
Pass the `community` and `setup_id` from the prompt, the exact HTTPS `origin`,
and the app name. Use `client_kind: "public"` for a browser app. For a
server use `client_kind: "confidential"` and the optional `launch_path`
for the return link. Send `redirect_paths` only for actual sign-in callbacks.
Use an existing community. App registration alone does not connect purchases.
Read `/communities/<slug>/builder/plans.json` and `/communities/<slug>/builder/apps.json` first.
Use the selected provider for new joins. Keep existing subscriptions, access,
keys and prices intact. For a landing page without a backend, follow the
[browser guide](build-a-connected-member-app.md). Only the server setup
needs the following credential step.

First omit `secret_sha256`. If the response says `existing`, verify the
deployed app ID and reuse the existing key. If it says `needs_credential`,
check the secret store first. For a new key, use `psk_` followed by 24
random bytes in lowercase hex. Generate and save the key in one trusted
backend operation. Only return the SHA-256 digest of the complete key,
including the prefix and no trailing newline, in lowercase hex. Send that
as `secret_sha256` in the same tool call. Never replace an existing key
or expose it in arguments, terminal output, source control or a prompt.

The response includes the public app ID, API origin (default `https://www.polynet.ai`), and member link.
From the deployed server, send an authenticated `GET /apps/v1/doctor` (or `GET /apps/v1/connection`)
using the bearer key and compare the returned `app_id`, plans, and webhook readiness with the expected
app. This check needs no email and changes no memberships. Report sign-in,
payment or deployment steps you could not verify separately.

## Read the current checkout

The builder’s `plans.json` and the authenticated `GET /apps/v1/doctor`
both include `checkout`. The separate tier inventory describes existing
rights. Never generate a purchase URL from that inventory.

| `checkout.status` | What to show for new paid joins |
|---|---|
| `native` | Use only `checkout.plans`. Each offer includes an exact `checkout_url`, `key`, `title`, `price` and `billing_period`. PolyNet’s Stripe Connect checkout carries the 2.9% platform fee. |
| `external` | Keep the purchase at the verified merchant for `external_stripe` or `whop`. PolyNet imports or receives access and charges no checkout fee. |
| `app_approval` | Keep the existing app’s approval flow. There is no public native offer. |
| `paused` or `none` | Hide paid buttons. Keep member sign-in and any available free or approval path. |

If a read fails or the response is unknown, leave purchases disabled.
`checkout.paid_joins_closed` prevents new native purchases and switches.
It does not cancel older subscriptions. Continue honoring all independent
rights and let each buyer manage billing where they paid.

For `sync: "provider"`, each entry in `external_plans` describes the last
Stripe or Whop sync. Check `status` and `last_success_ms`. A successful
sync describes a past import. It neither verifies an individual buyer
nor supplies a checkout URL. Treat pending and failed imports as incomplete.
Never send a second sales report for provider imports.

For `sync: "connected_app"`, only the authorized app and community managers
see the expected private terms. `check_required` means the selling server
must still check the verified buyer before any purchase.

## What You Need

For manual setup, open **Settings → Your app → Show options**. Save the
keys when shown. For agent setup, check the server's secret store.

- `POLYNET_APP_SECRET`: starts with `psk_`. Server only. Never in browser code,
  never committed.
- `POLYNET_WEBHOOK_SECRET`: starts with `whsec_`. For checking Polynet's
  webhooks. Only needed if you set a webhook address.
- `POLYNET_API_ORIGIN`: PolyNet's API origin — defaults to `https://www.polynet.ai` in production (also shown under Your app).
- Optional SDK: `npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.3.1.tgz` provides typed helpers (`createPolynetApp`, `connection.doctor()`, `checkout.checkExternal()`, `purchases.getPolynetPurchase()`, `sales.report()`, and `verifyPolynetWebhook()`).

Your **plans** are in Manage → **Plans**. Each has a key (the base membership
is always `member`) and **grants**: the names your app checks, such as
`yourapp:pro`. Every member also holds `community`, and `pod:<slug>` for each pod
they are in. Gate features on grants, never on prices.

## Honor existing purchases of a shared bundle

For example, you can bundle a workshop in your app with community membership.
A buyer pays once. Check both sources for existing purchases even after
choosing one checkout for new sales.

1. Match each public product plan to its PolyNet plan key and named grants
   under **Plans**. Higher product-only plans can include the community
   without appearing for sale on PolyNet.
2. Product purchase → report the buyer's qualifying plan to the sales endpoint.
   Link the buyer directly to the member page. A member link is navigation only.
3. PolyNet purchase → check the verified buyer's PolyNet subscription on the
   product server and honor its grants in the product's usual plan check.
   Give the buyer one workspace and let them manage billing where they paid.
   Never report that access back as a new sale.
4. Test both directions, including canceled and overlapping subscriptions.
   A free seat, a comp, and an app-reported sale do not prove a PolyNet
   payment. Treat a checked connection alone as a partial installation.

## Choose one checkout for your community

In **Settings → Plans → Add plan**, choose the provider for new paid
memberships. You can have several plans with the same provider.

- **Stripe Connect** sells through Polynet with your connected Stripe account.
- **External Stripe** uses your own Stripe checkout. Under **Sync purchases**,
  choose your connected app if it already reports sales. Otherwise enter a
  recurring `price_…` ID and a restricted read-only key for prices,
  subscriptions, customers, invoices and charges.
- **Whop** imports a `plan_…` variant. Create an account API key with only
  `plan:basic:read`, `member:basic:read` and `member:email:read`.

Check the Whop label before entering a key or updating a connection.
For an existing Whop import check `checkout.whop_environment`. Use only
`live` for real sales. A missing environment means stop and verify setup.
**Whop sandbox** on staging accepts test variants and keys from
[sandbox.whop.com](https://sandbox.whop.com/dashboard/developer).
**Whop live** on production imports real memberships from
[whop.com](https://whop.com/dashboard/developer). Use the same environment
for the variant, key and optional webhook. The keys look alike. If the
environment is unavailable, leave the connection unchanged.

Choosing an external provider closes new Polynet paid joins and plan
switches for the entire community. Existing subscribers keep their billing
and access. Resolve any pending payments before switching. Follow-up plans
use the same provider and sync method. Disconnecting or stopping sales
leaves Polynet checkout closed.

### Sync Stripe or Whop without writing code

Use a new plan name. Choose grants and optional pods, confirm closure
of Polynet paid joins, then select **Connect and import**. Polynet checks
earlier payments and reads the offer before saving. Buyers claim access by
signing in with the same verified email. Your provider handles charges
and refunds. Polynet creates no price, fee or purchase link for these plans.

**Sync now** requests a fresh read. **Connection** shows the optional
webhook URL. At Stripe, subscribe to subscription, invoice, charge refund
and dispute events on your own account. At Whop, subscribe to membership
changes and pin the webhook to `2026-12-23`. Enter the signing secret and
re-enter your API key in Polynet. Leaving the signing secret blank removes
the webhook and keeps periodic sync. Never send keys to a chat or an agent.

A signed event requests a fresh provider read. Periodic checks run roughly
every 30–35 minutes for small offers. Large imports take longer. Existing
access remains on file if a scan fails. Check permissions, update
credentials and sync again.

Stripe trials and active subscriptions with a paid latest invoice qualify
until their current period ends. Pauses, past-due renewals, cancellations,
full refunds or disputes on that payment stop access. Whop follows
`active`, `trialing` and `completed` personal memberships until expiration.
Past-due memberships do not qualify. For a Whop refund, end the membership
at Whop if access should stop. Each purchase is tracked separately.

**Disconnect** removes the stored key and ends only that plan’s access.
It does not cancel anyone’s subscription. Handle billing at the provider
before disconnecting. Reconnecting requires a new plan name.

## External checkout

If your app collects payment, its server can own a plan. The community
owner chooses **Settings → Plans → Add plan → External Stripe**, selects
the connected server app under **Sync purchases**, enters the grants, selects one hidden pod without
a separate price and confirms closure of new Polynet paid joins and plan
switches. This requires a new plan name. Check the saved key. The binding,
grants and pod are fixed. Existing billing and access continue. Stopping
sales leaves other checkout links closed. Resolve older checkouts first.
Polynet checks Stripe for confirmed expirations and never cancels a payment
during setup.

The selling app verifies the buyer's email. Before starting a purchase,
send the expected plan key, exact set of grants and hidden pod slug.

```http
POST {POLYNET_API_ORIGIN}/apps/v1/checkout
Authorization: Bearer {POLYNET_APP_SECRET}
Content-Type: application/json

{"email":"buyer@example.com","external":{"tier":"builder","grants":["example:access","example:builder"],"pod":"workshop"}}
```

Proceed only on a successful response with your app ID, `status: "clear"`
and matching `external` terms. Hold on `held`, `pending`, `unavailable`,
errors or an unexpected response. An email-only check for an ordinary
sale cannot verify a named external plan. Never send `approve` here.
This check creates no reservation. Prevent duplicate purchases in your
billing system and handle payment, renewal, cancellation and refunds there.

The server SDK checks the returned app ID and exact terms for you. Pass
your product’s expected mapping from trusted server configuration.

```ts
const check = await polynet.checkout.checkExternal(verifiedEmail, {
  tier: "builder", grants: ["example:access", "example:builder"], pod: "workshop",
});
if (check.status !== "clear") throw new Error("Hold this purchase");
```

Report confirmed access through the sales endpoint below. Include the
original `occurred_at_ms` on every report and the plan key while active. A buyer who has yet to sign up can claim access
with the same verified email. Use the member link after payment. No
Polynet price, checkout session, application fee or subscription is created.

## 1. Report Your Own Sales

Report only subscriptions that include community access. Skip unrelated
products entirely, including their renewals and cancellations. An active
report without a tier grants base membership. An inactive report ends
the access your app reported for that email, even with a different
`external_ref`.

When a qualifying subscription starts, renews, changes plan or ends, send
the person's **current** access across all qualifying subscriptions. If a
workshop plan ends and a legacy base membership remains, send `active: true`
without a tier. Include the original event time on each report and retry
so delayed events cannot undo a newer purchase or cancellation.

```http
POST {POLYNET_API_ORIGIN}/apps/v1/sales
Authorization: Bearer {POLYNET_APP_SECRET}
Content-Type: application/json

{
  "email": "buyer@example.com",
  "active": true,
  "tier": "pro",
  "external_ref": "sub_123",
  "occurred_at_ms": 1797512400000,
  "attribution": {
    "de_aid": "optional-uuid",
    "de_cid": "optional-uuid",
    "utm_source": "youtube",
    "utm_campaign": "spring-launch"
  },
  "revenue": {
    "amount_base_units": 4900,
    "currency": "USD",
    "billing_interval": "monthly"
  }
}
```

- `active`: `true` while they should have access (Stripe `active`, `trialing`,
  `past_due`), `false` once it ends (`canceled`, `unpaid`, `incomplete_expired`).
- `tier`: the plan key in Polynet. Leave it out for the base membership.
- `external_ref`: optional, your own subscription id, for tracing.
- `occurred_at_ms` is the original event time in Unix milliseconds
  (a nonnegative safe integer). External checkout apps must send it on
  every report, including cancellations. Older reports and duplicates
  return `ignored_stale`. Cancellation wins ties. Use a later event time
  for restoration. Legacy integrations retain optional timestamps and
  arrival order for ties. Each app reports one current state per email.
  If multiple products qualify, report the remaining plan when one ends.
- `attribution`: optional first-touch acquisition and Distribution Engineer tags
  (`de_aid`, `de_cid`, `utm_source`, `utm_medium`, `utm_campaign`, `utm_content`,
  `referrer_host`, `referral_code`). Stored on the grant until the buyer signs
  in, stamped onto their membership (without overwriting an existing source),
  and automatically delivered to your connected Distribution Engineer workspace
  when `de_aid`/`de_cid` are present.
- `revenue`: optional outside-app plan price (`amount_base_units`, 3-letter ISO
  `currency`, optional `currency_decimals`, and `billing_interval`: `"monthly"`,
  `"annual"`, or `"one_time"`). Populates Member Records (labeled *billed in
  app*) and Analytics LTV by source with **0% Polynet fee**. Never counts toward
  Chief of Staff Verified Saved Revenue. Malformed optional `attribution` or
  `revenue` fields are safely ignored and never block access grants.

The response says what happened: `in`, `waiting_for_account` (no Polynet account
with that verified email yet; they're let in when they sign up with it),
`kept_out` (they left, were removed or are blocked; a sale never puts them back,
but someone who left can join again themselves without paying twice),
`ended`, `kept_by_other_access` (something else still lets them in), or
`ignored_stale` (a newer report is already on record).

Do this after your own billing has recorded the change, and never let it fail
your billing: log errors and move on.

```ts
export async function reportSaleToPolynet(sale: { email: string; active: boolean; tier?: string; externalRef?: string; occurredAtMs?: number }) {
  const origin = process.env.POLYNET_API_ORIGIN;
  const secret = process.env.POLYNET_APP_SECRET;
  if (!origin || !secret) return; // not connected: do nothing
  try {
    const response = await fetch(`${origin.replace(/\/+$/, "")}/apps/v1/sales`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({
        email: sale.email.trim().toLowerCase(),
        active: sale.active,
        occurred_at_ms: sale.occurredAtMs,
        ...(sale.tier ? { tier: sale.tier } : {}),
        ...(sale.externalRef ? { external_ref: sale.externalRef } : {}),
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.error("polynet sale report refused", response.status);
  } catch (error) {
    console.error("polynet sale report failed", error);
  }
}
```

## 2. Ask What Someone Has

From your server, with a **verified** email (one your sign-in has confirmed):

```http
GET {POLYNET_API_ORIGIN}/apps/v1/access?email=buyer%40example.com
Authorization: Bearer {POLYNET_APP_SECRET}
```

```json
{ "allowed": true, "tier": { "key": "pro", "name": "Pro" }, "grants": ["community", "yourapp:pro"] }
```

- `allowed` is Polynet's own decision: a live Polynet subscription, a sale you
  reported, or a free or comped membership. Blocked people and archived
  communities are never allowed.
- Someone unknown, unverified or not a member gets the same answer:
  `{ "allowed": false, "tier": null, "grants": [] }`.
- `tier` is the highest plan they hold; `grants` are all of them.

### Verify a paid membership

For a paid bundle use `GET /apps/v1/access?email=<verified_email>&source=polynet`.
It restricts the check to the current Polynet-billed subscription and that
plan's grants. It excludes app sales, manual seats and pod grants. The
response explicitly includes `source: "polynet"` and the authenticated
`app_id`. When allowed it also includes a stable per-app `member_id`,
`period_end_ms`, `access_until_ms`, and `cancel_at_period_end`.
- `period_end_ms` is the Stripe billing period end.
- `access_until_ms` is the authoritative end of the current access window computed by Polynet: for auto-renewing subscriptions (`cancel_at_period_end: false`), Polynet includes a 48-hour renewal webhook grace past `period_end_ms` so customers are never locked out while Stripe's renewal webhook is in flight; for canceled subscriptions (`cancel_at_period_end: true`), `access_until_ms === period_end_ms` with zero grace. Trust `access_until_ms` instead of inventing your own grace window.
Check the source, `app_id`, and `grants` before trusting the grant. Bind the
purchase once to the verified owner. Do not grant from a redirect, a price, or
the default union response when you need proof of an independent payment.

Combine it with your own records: a person can use a feature if **your own
billing** gives it or **Polynet's grants** include it. If Polynet can't be
reached, fall back to your own records only (fail closed for Polynet-sourced
access). Cache policy: with a verified Standard Webhooks receiver you may cache
an access read up to 24 hours (triggering an immediate async re-read on
`access.changed`, capped at 15 minutes if that re-read fails); without a
webhook receiver, keep cache TTL short (up to 1 minute for live request gating,
or up to 15 minutes for background jobs).

```ts
export async function polynetAccess(email: string): Promise<{ allowed: boolean; grants: string[] }> {
  const origin = process.env.POLYNET_API_ORIGIN;
  const secret = process.env.POLYNET_APP_SECRET;
  if (!origin || !secret) return { allowed: false, grants: [] };
  try {
    const url = `${origin.replace(/\/+$/, "")}/apps/v1/access?email=${encodeURIComponent(email.trim().toLowerCase())}`;
    const response = await fetch(url, { headers: { authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) return { allowed: false, grants: [] };
    const body = await response.json();
    return { allowed: body.allowed === true, grants: Array.isArray(body.grants) ? body.grants : [] };
  } catch {
    return { allowed: false, grants: [] };
  }
}
```

## 3. Hear When It Changes (Optional)

If you set a webhook address (public `https` only), Polynet sends signed
events over [Standard Webhooks](https://www.standardwebhooks.com):

- **`access.changed`** whenever someone's access or subscription state may have changed: they joined, paid, renewed (`period_end_ms` advanced), scheduled or reversed cancellation (`cancel_at_period_end` toggled), lapsed, left, were removed, changed pods, or a plan's grants changed. It carries only the verified `email` (or `{ "test": true }` from `POST /apps/v1/doctor/test-event` with no member data). Ask the access check again; don't trust anything else in it. Keep serving cached access while your immediate async refresh runs (bounded to at most 15 minutes if the refresh fails) so renewals never flicker.
- **Universal member outcomes** (`member.joined`, `member.activated`,
  `member.retained_30d`, `member.retained_90d`, `member.saved`,
  `member.churned`) so any connected app or attribution system can measure real
  downstream member quality. Each outcome event is deduplicated per membership
  cycle and carries `data.community_slug`, `data.email`, `data.user_id` (your
  pairwise `pusr_...` when linked), `data.attribution` (`source`, `source_label`,
  and any captured `anonymous_id`, `click_id`, `utm_*`, `referrer_host`,
  `referral_code`), and `data.outcome`.

All events follow [Standard Webhooks](https://www.standardwebhooks.com): headers
`webhook-id`, `webhook-timestamp`, `webhook-signature`. The signature is
`v1,` + base64 HMAC-SHA256 of `{id}.{timestamp}.{raw body}`, keyed with the
base64 part of `POLYNET_WEBHOOK_SECRET` (after `whsec_`). Reject anything more
than five minutes old, and use `webhook-id` to ignore repeats (it stays the
same when Polynet retries). Answer `2xx` quickly; Polynet retries for a day.

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export async function handlePolynetWebhook(request: Request): Promise<Response> {
  const id = request.headers.get("webhook-id") ?? "";
  const timestamp = request.headers.get("webhook-timestamp") ?? "";
  const signatures = (request.headers.get("webhook-signature") ?? "").split(" ");
  const body = await request.text();
  const secret = process.env.POLYNET_WEBHOOK_SECRET ?? "";
  if (!id || !timestamp || !secret) return new Response(null, { status: 400 });
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return new Response(null, { status: 400 });
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
  const valid = signatures.some((candidate) =>
    candidate.length === expected.length && timingSafeEqual(Buffer.from(candidate), Buffer.from(expected)));
  if (!valid) return new Response(null, { status: 401 });
  // if (await alreadyHandled(id)) return new Response(null, { status: 200 });
  const event = JSON.parse(body) as { type: string; data: { email: string } };
  if (event.type === "access.changed") {
    // Drop any cached access for event.data.email; the next request asks again.
  }
  return new Response(null, { status: 200 });
}
```

## 4. Link Both Ways

Buyers should never hunt for the other half of what they bought.

**Polynet → your app.** Set your app's address under Your app. Every member then
sees a link to it in your community's left column. Nothing to build. If your app
tracks its own links, the address can be one of your tracked links, so your
reports show the community as a source.

**Your app → Polynet.** For a buyer you have already reported, set your app
address under Your app and use
`https://www.polynet.ai/c/<your-community>?intent=member&app=<your-public-app-id>`.
Use the app ID here. Keep the secret on your server. Polynet opens chat for a
signed-in member or asks them to sign in with the same verified email.
Someone using the wrong account can switch accounts without seeing checkout.
This link grants nothing by itself. The ordinary community address without
these parameters still shows your public offer.

Where to put it is your call. Good places, most useful first:

1. **After purchase**: on your success or welcome screen, "Join the
   community". This is the moment the buyer is most likely to go.
2. **Main navigation**: a "Community" item in your sidebar, top bar or app
   menu, so it is always one click away.
3. **Onboarding**: a step or checklist item in your first-run flow.
4. **Account or billing page**: next to the plan, "Your plan includes the
   community".
5. **Help menu**: "Ask the community" beside your docs and support.
6. **Welcome email**: a line with the link.

Open it in a new tab. Show it only to people whose plan includes the community
(everyone with an active plan, unless you sell plans without it). Use your own
design system; the word "Community" (or your community's name) is enough.

## 5. Sign In With Polynet & Direct Plan Checkout Links (Unified Gate)

If you are building a new app and want Polynet to be your only sign-in and checkout (zero separate password auth or Stripe code):

1. Register your exact callback URL(s) under **Settings → Your app → Sign-in callbacks** (public `https://` URLs, or `http://localhost` for local development; no `#` fragments).
2. Redirect users to:
   ```text
   https://www.polynet.ai/oauth/authorize?client_id={APP_ID}&redirect_uri={EXACT_CALLBACK}&response_type=code&code_challenge={S256_CHALLENGE}&code_challenge_method=S256&state={RANDOM_STATE}
   ```
3. On callback, verify `state`, then exchange the one-time `code` server-to-server with PKCE `code_verifier`:
   ```http
   POST {POLYNET_API_ORIGIN}/apps/v1/oauth/token
   Authorization: Bearer {POLYNET_APP_SECRET}
   Content-Type: application/json

   { "grant_type": "authorization_code", "code": "pcode_...", "redirect_uri": "{EXACT_CALLBACK}", "code_verifier": "..." }
   ```
   The response returns `{ "user": { "id", "email", "email_verified", "name", "avatar_url" }, "access": { "allowed", "tier", "grants" } }`. Keep checking `GET /apps/v1/access?email=...` for live grant authority (never store permanent grants in a cookie).
   Users must have a verified email and completed Polynet account setup (profile and platform terms) to authorize; new users are guided through setup or community join automatically and returned straight back to `/oauth/authorize` to complete sign-in. Removing a callback URL in Settings immediately invalidates any unredeemed codes issued for that URL.
4. Use only an offer’s returned `checkout_url` for native paid joins.
   A confidential app with a registered app address can append its public
   `app` ID to return there. Preserve the plan and period. For a signed-in
   browser return use [app.join](build-a-connected-member-app.md).

## Member milestones

Report a product milestone or daily activity to the Members board. This lets
Chief of Staff recognize active members even when they have not posted.

```http
POST {POLYNET_API_ORIGIN}/apps/v1/milestones
Authorization: Bearer {POLYNET_APP_SECRET}
Content-Type: application/json

{ "user_id": "pusr_...", "milestone": "launched_first_campaign", "label": "Launched first campaign", "outcome": "Launched first campaign", "idempotency_key": "camp_123" }
```
- Identify the member with either `user_id` (`pusr_...` from Sign in with Polynet) or their verified `email` (if both are supplied, they must refer to the same verified member).
- To report daily active app usage without a milestone (works for UI, API, and MCP usage), send `{ "email": "member@example.com", "active": true }` (or `"user_id": "pusr_..."`). Pure active pings are deduplicated to at most one write per UTC day.
- Matching custom checkpoints on the Member Board tick automatically (and auto-advance if Auto-move is enabled). Unconfigured milestones are surfaced on the Member Board for one-click tracking.
- Returns `{ "recorded": true, "stage_key": "...", "stage_name": "...", ... }` for active verified members (`"deduplicated": true` on repeat `idempotency_key` or same-day active pings), and `{ "recorded": false }` for unknown, unverified, non-member, or blocked users. Always send fire-and-forget with a short timeout so it never blocks app actions.

## Rules

- The secrets live in server environment variables only.
- Only send emails your sign-in has verified.
- Hold a new external purchase if its eligibility check fails. Queue retries for a confirmed purchase. Keep account sign-in and existing billing available.
- Gate on grants, not prices or plan names.
- Polynet never needs your users' passwords, and you never need theirs.
- Test against Polynet's staging with test purchases only. Never send real
  customers to a test Polynet: give your app a switch for who it reports
  (your test buyers while testing, real buyers once live on production).

## Check It Works

1. Verify the server key, community, plans, and webhook readiness with `GET /apps/v1/doctor` (or `GET /apps/v1/connection`) and confirm `app_id` and `checkout`. In an authorized test environment with a webhook URL, send a signed zero-PII test event with `POST /apps/v1/doctor/test-event` and verify your signature check accepts it.
   Run the following purchase checks in a test environment only.
2. For bundle apps that also sell their own subscriptions, verify `GET /apps/v1/access?email=<verified_email>&source=polynet` returns `source: "polynet"` and your exact `app_id` (and never echoes your own app sale back).
3. Make a test purchase in your app (test mode). Polynet's response should be
   `in`, and the buyer appears in Members as "Through your app".
4. Call the access check for that email: `allowed: true` with your plan's grants.
5. Cancel the test subscription: the report returns `ended` and the access check
   removes those grants. Independent rights must remain.
6. Open your community: your app's link is in the left column. Click the
   community link in your app: it opens your community.
