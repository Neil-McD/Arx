---
id: product.guide.build_connected_member_app
title: Build a landing page or member app on your domain
audience: builder, llm
status: alpha-current
last_verified: 2026-12-30
---

# Build a landing page or member app on your domain

Keep your site and domain. PolyNet handles sign-in and membership checks.

## Start with one prompt

In **Settings → Your app → Copy setup prompt**, copy the prompt to your coding
agent with your site project open. Add your domain and goal.

> Build a landing page for my existing community at https://join.example.com.
> Read the current offers with PolyNet MCP. Use a live price and period for
> each native plan. Keep any external purchase with the existing seller.
> Give members a sign-in button and return them here after verified access.
> Use the starter if this project is empty. Check the mobile experience,
> cancellation and a failed return without charging or enrolling anyone.

## 1. Choose the shortest route

Read `/communities/<slug>/builder/plans.json` with `polynet_read`. Only the
owner or an admin sees this file. Its `tiers` describe existing rights.
Its `checkout` describes new joins.

- **Just a link into PolyNet** — use `checkout.join_url` for the membership
  page or a specific `checkout.plans[].checkout_url` for a native offer.
  Default to this for a marketing page. A normal link needs no app, key,
  JavaScript or return callback. To preserve campaign attribution, include
  only supported campaign tags in that link. Never copy the whole query string.
- **Return to your own site signed in** — use a public browser app below.
- **External Stripe or Whop** — link only to the seller’s verified checkout.
  No native offer appears for a plan billed elsewhere. Let returning buyers
  sign in after their access syncs. [See how to check billing](connect-your-app.md).

Never build a Buy button from `tiers` alone. A paused, unavailable, archived
or approval-only plan has no public checkout URL. An open community can
have both a free join and separately priced upgrades.

## 2. Connect your domain

Use your final HTTPS origin. Before checkout, test the callback in a fresh tab.
A redirect to another hostname loses the tab’s sign-in state.

Call `polynet_connect_app` through the [official MCP](connect-polynet-mcp.md)
using your actual community and domain. Include `setup_id` when using a
copied setup prompt. Use `create_if_missing: false` for an existing community.

```json
{
  "community": "my-club",
  "create_if_missing": false,
  "client_kind": "public",
  "origin": "https://join.example.com",
  "redirect_paths": ["/"]
}
```

The response includes the registered client, callbacks, `install`, `snippet`
and current `admission`. Reuse the existing registration for this exact
origin. A public client has one origin and up to five exact callback paths.
Reserve a copied setup for the final origin. Use `createMockBrowserClient()`
for local development. A real loopback callback needs its own registration
and a fresh setup. Each community can connect up to three apps. Never
register a wildcard, temporary preview or unrelated site. Registration alone
doesn’t add a website to member navigation. To add a member destination,
use **Settings → Your app → Manage → App address**.

## 3. Start with plain HTML or use your own app

**Empty project** — Download the [SDK and starter](https://www.polynet.ai/sdk/polynet-app-sdk-0.3.1.tgz).
In an empty folder extract the browser files. Set `YOUR-SLUG` in `landing.js`
and serve that folder at your registered origin. The starter uses `/` as its
callback and needs no build step.

```sh
curl -fsSLo polynet.tgz https://www.polynet.ai/sdk/polynet-app-sdk-0.3.1.tgz
tar -xzf polynet.tgz --strip-components=1 package/index.html package/landing.js package/landing.css package/dist
```

**Existing project** — Install the browser SDK.

```sh
npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.3.1.tgz
```

Add `<div id="membership"></div>` and run the following module on both your
landing page and the registered callback. The starter includes the full
error and retry handling.

```js
import { connect, memberEntryLabel } from "@polynet/app-sdk/browser";

const app = connect({ community: "my-club", scopes: ["member:read"] });
const state = await app.ready();
const panel = document.querySelector("#membership");
function button(text, run) {
  const node = document.createElement("button");
  node.textContent = text;
  node.onclick = async () => {
    node.disabled = true;
    try { await run(); }
    catch { panel.textContent = "Couldn’t continue. Refresh to check current options."; }
  };
  panel.append(node);
}

if (state.status === "member") {
  panel.textContent = "Welcome to " + state.me.community.name;
  // Show restricted features only with the matching live state.me.access.grants.
} else if (state.status === "guest") {
  const { admission } = state.config;
  for (const offer of admission.plans) {
    const period = offer.billing_period === "annual" ? "year" : "month";
    button(offer.title + " · " + offer.price + "/" + period, () =>
      app.join({ plan: offer.key, billingPeriod: offer.billing_period }));
  }
  button(admission.entry === "paid" ? "Sign in" : memberEntryLabel(admission), () => app.signIn());
} else if (state.status === "denied") {
  button("Try signing in again", () => app.signIn());
} else {
  panel.textContent = "Couldn’t check membership. Please try again.";
}
```

On sign-in or checkout the SDK forwards `utm_source`, `utm_medium`,
`utm_campaign`, `utm_content` and valid `de_cid` and `de_aid` UUIDs on the
current page. Keep campaign values public and concise. Set `forwardCampaign:
false` in `connect` to opt out. Keep all unrelated parameters private.

If a buyer cancels at Stripe, they can retry or go back to the registered
site. Handle `denied` without assuming a payment succeeded or failed.
If a seller’s payment is still syncing, offer sign-in with the purchase
email and a way to recheck access. Never charge again to restore access.
Send members to their community settings for native plan changes.

`app.join({ plan })` refreshes the offer, then opens the selected plan for
confirmation in this tab. Supply `billingPeriod` when one key has monthly
and annual prices. The base key is `member`. If a plan disappears, refresh
the options and let the visitor decide. Never substitute another price.

A new buyer confirms the price, pays through Stripe Connect, signs in to
PolyNet and consents to your site. Existing members can continue sign-in
without paying again. After the return, `app.ready()` verifies live access.
Use `app.signIn()` for a free join, request or returning member. Ask for
`member:write` or `guide:chat` only when those features are needed.

The SDK uses the current registered path, then a registered root or unique
callback. Set `redirectUri` explicitly if several choices remain. A local
`returnTo` path and a private JSON `continuation` (up to 32 KiB) stay in
the original tab. The handoff lasts 30 minutes. If it expires or the buyer
changes tabs, sign in again with the email used to pay. Never ask a paid
buyer to pay again to restore a session.

### Verify before launch

Check DNS, TLS and the deployed callback.
Request `GET https://www.polynet.ai/apps/v1/public/config?community=<slug>`
with the site’s `Origin`. Expect its own `Access-Control-Allow-Origin`,
the expected client ID and `redirect_urls`. An unregistered origin gets
404. Test the selected plan, cancellation, an existing member and loss of
access with test identities and simulated payments. A redirect or URL
parameter grants no access.

### Browser Security Guarantees

Use OAuth 2.1 with PKCE S256, random `state`, the exact callback and a 35-minute sign-in window.
Keep the four-hour `pmem_` token in tab-scoped `sessionStorage` or memory
(`persistSession: false`). Never use cookies or `localStorage`. Check `GET /apps/v1/member/me`
for current access. Even owners have member permissions here. Sign-in returns a
pairwise ID, name, avatar URL and access. It omits email.

Use the registered CORS origin with `credentials: "omit"`. Allow
`connect-src 'self' https://www.polynet.ai` and keep `script-src 'self'`.
Cloudflare rate-limits reads. Send the token in the `Authorization` header, including for streams.

## 4. Add member features

Request only the scopes you need from `member:read`, `member:write` and `guide:chat`.

- `discover()` returns client, community, origins, scopes and admission. `me()` returns user, community, access, scopes and Guide availability.
- `changes.list({ cursor, limit })` covers seven days of thread, reply, reaction, pin, event and pod changes. Keep `next_cursor` even when `has_more` is false. Deduplicate by `change.id` and refresh authorized data on `reset_required`.
- `channels.list` (visible `pinned_root_id`), `channels.markRead`, `threads.list`, `threads.get`, `threads.create`, `threads.replies`, `threads.reply` (posts and replies include `via_ai`), `reactions.set`
- `courses.list`, `courses.get`, `courses.lessons`, `courses.progress`, `lessons.get`, `lessons.setDone`
- `pods.list`, `pods.get`, `pods.requestJoin`, `events.list`, `events.get`, `events.callRoom`, `events.joinCallRoom` (single-use participant handoff valid for 60 seconds)

### Characters and Guide conversations

Each app has private Guide history. Only PolyNet for Mac can request fresh,
time-limited access to the active web chat. Older Mac chats stay separate.
Neither `guide:chat` alone nor a loopback URL grants web history.

Use `guide.thread({ character? })`, `guide.sendTurn({ text, character?, surface_context? })`,
`guide.getTurn`, `guide.streamTurn` (fetch-SSE with `Last-Event-ID` and polling fallback),
`guide.waitForTurn`, `guide.approvals({ character? })` and `guide.answerApproval`.
Surface context accepts a location and at most one resource.

`characters.list()` returns all active characters in one page, regardless of
limit. They share the Guide plan and member permissions. The API returns
`slug`, `name`, `role`, `bio`, `avatar_url` and `location`. The API omits instructions. The model sees them, so keep secrets out.

Inspect `/communities/<slug>/builder/characters.json` and save characters with
`polynet_save_character`. A community can have 12 active characters and 48 in
total, including archives. Keep each name, role and bio on one line. Omit the
slug to derive a new one from the name. A collision returns `character_slug_exists`.
Pass the existing slug to update or archive a character.

Each character has its own history and pagination cursors. One turn can be
queued or running per member in your app and community. A pending approval
leaves the other characters available. Archiving a character prevents a pending
post from being approved. Retry an interrupted send with the same idempotency key.

When opening a thread, stream its `active_turn_id` if present. After
`guide.answerApproval`, both `done` and `declined` describe the card decision.
Call `guide.streamTurn(answer.turn_id)` to receive the follow-up.

## 5. Three.js / WebGL World Recipe

Map landmarks to community features, such as a forum to `#general` or an
academy to courses. Fetch on entry, focus and actions, never in
`requestAnimationFrame`. Update badges and gates from `me.access.grants`
and `course.completed_count === course.lesson_count`.

## 6. Connect a backend when needed

If your product already handles purchases, use the
[server integration guide](connect-your-app.md). Billing checks, sales reports,
milestones and webhook credentials belong on a trusted server. Keep server
credentials out of all browser builds.
