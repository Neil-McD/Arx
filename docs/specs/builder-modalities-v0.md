# Builder modalities: one door (v0)

Status: agreed with Neil on 2026-11-07 as product direction; simplified with
Neil on 2026-11-12 to **two modes and one rule** (below). Built so far is
under "Build status".

## Two modes, one rule (Nov 12)

**The commission follows the checkout.** A sale through Polynet's checkout pays
Polynet's 2.9%; a sale a builder's app makes through its own checkout, and
reports to Polynet, pays nothing. A person's access is the union of what each
side sold them. That gives two modes, with no setting to choose between them:

1. **Polynet is the only checkout:** commission on both sides (community and
   product). Community-only builders, and products built on Polynet.
2. **The builder also sells through their own checkout:** commission on the
   Polynet side only. Someone who finds the product through Polynet buys
   through Polynet's checkout; someone who finds it on the builder's own site
   buys there. Distribution Engineer is this mode.

A builder is in mode 2 the moment their app reports its own sales. "Came
through Polynet" means "paid through Polynet's checkout"; commission on later
off-Polynet purchases (referral tracking) is the deferred affiliate system.
The three modalities below are the original Nov 7 framing, kept for history.

## The thesis

Services, software and community are converging into one service:

- **Software does the work** (Distribution Engineer runs campaigns; a fitness
  app runs programmes).
- **Information makes the software smarter and explains what's happening**:
  the community agent's memory of each member, their goals and progress.
- **People make it stick**: community, coaching, support and belonging. This is
  the moat; the software can be copied, the relationship around it can't.

Polynet is where those come together: a community with an agent that helps
members execute at scale, keeps track of where each one is, and couples
tightly to the builder's own product.

## Who it's for, in order

1. Builders selling software or a service who want community, support and an
   agent around it. Distribution Engineer is the archetype; Neil is customer
   zero.
2. Coaches and course sellers: the same shape, with a programme instead of an
   app.
3. Pure communities (streamers, gamers). They must work well, but they don't
   set priorities.

## The three modalities

### 1. Community only

The community, coaching or content is the product; there is no separate app.

- Members buy through Polynet's checkout (Stripe Connect on the builder's
  account). Polynet takes its 2.9% application fee.
- The agent, if used, is paid for separately.
- Works today; more than one tier comes with "plans with grants" below.

### 2. Building a product on Polynet

The builder is creating software, and **Polynet is the only gate**: one
purchase and one sign-in give access to both the community and the app.

- Members buy through Polynet's checkout (Stripe Connect); Polynet takes 2.9%
  on everything sold.
- The app relies on Polynet for identity and entitlement: "Sign in with
  Polynet", an access check, and notifications when someone's access changes.
- The builder never builds login or billing.
- Tiers move together: a community plan carries the app tier with it (for
  Distribution Engineer, $47 / $197 / $297 → Connect / Setter / CRIS).

### 3. Already has a product

The builder's app keeps its own login and billing and does most of the selling.

- The app brings its customers into Polynet ("this person is a customer, on
  this tier"); Polynet invites them into the community.
- They come for the agent and the community around their product, and pay
  Polynet for the agent.
- No Stripe Connect and no fee on sales made in their own app.

## The money rule (all three)

- **The fee follows the checkout, not the kind of builder.** Any sale through
  Polynet's checkout pays 2.9%; any sale through the builder's own checkout pays
  Polynet nothing.
- **Everyone who uses the agent pays for the agent.**
- Why this is fair: a modality-2 builder pays on every sale because Polynet runs
  their sign-in, checkout, plans, upgrades, refunds and app access. A
  modality-3 builder who also sells in the community pays the same 2.9% on
  those sales. Avoiding the fee means building and running your own login and
  billing, which is the cost the fee spares you.
- Modality 3 selling inside the community (connecting their existing Stripe
  account so community sales land beside their app's) follows the same rule,
  but is **deferred** until a builder asks for it.

## The contract (shared building blocks)

- **Plans carry grants.** A plan is a price plus named grants (`community`,
  `de:connect`, `de:setter`, `de:cris`). Apps read grants, never prices.
  Upgrading or downgrading swaps the plan on the same subscription. Model it
  this way from the start, even when a builder has one tier.
- **One owner per grant, so no drift.** A grant sold through Polynet's checkout
  is owned by Polynet; a grant reported by the builder's app is owned by the
  app. A person's access is the union. Nothing is copied back and forth.
- **Sign in with Polynet** (OAuth / OpenID Connect) for modality 2. Each
  connected app gets a client ID, a secret and allowed return addresses per
  community.
- **Access check and notifications:** "what does this person have in this
  community?", plus signed webhooks when access is granted, changed or ended.
- **Onboarding call** for modality 3: the app adds a person with a tier;
  Polynet invites them, linked by verified email.
- **The agent bridge** (all modalities): the app sends each member's progress
  in; the agent acts in the app through tools (MCP both ways).
- **How builders integrate:** the standards above work from any stack; a thin
  TypeScript SDK (`@polynet/sdk`) wraps the common calls, extracted from the
  first pilot rather than designed up front; docs plus a Polynet skill or MCP
  tool let a builder wire it in one prompt, since most will build with AI.

## Build order

1. **Modality 2, with Distribution Engineer as the pilot.** Distribution
   Engineer has its own WorkOS login and Stripe code but no users, so Polynet
   becomes its only gate. It already gates every action by plan through one
   access check (`crisBilling.access`), which is the seam to swap.
   - Polynet: plans with grants; connected-app registration; Sign in with
     Polynet; the access check and notifications.
   - Distribution Engineer: sign in with Polynet; access reads Polynet grants;
     its "Buy" goes through Polynet's checkout; its own checkout is switched
     off.
   - Then extract the SDK, then the agent bridge.
2. **Modality 3, minimum version:** the onboarding call and agent-plan billing.
3. **Later, on request:** modality-3 builders selling in their community.

## Build status

- **Slice 1 (built, staging):** tiers and grants. `convex/communityTiers.ts`.
  A membership holds one tier; each tier gives grants (`de:setter`), plus
  `community` for every member and `pod:<slug>` per pod they can enter, worked
  out when asked, never stored apart. Today's single price is the base tier
  `member`; Settings, the doorstep and checkout read only it, so existing
  communities are unchanged. A tier's price is its own price point (a new
  amount is a new price; members keep theirs). Builders manage Plans in
  community settings (design v1). Checkout accepts a tier key; buying a tier
  from an app is slice 3.
- **Research (Nov 12):** Whop (OAuth 2.1 + PKCE, server `checkAccess`),
  Patreon (OAuth, gate on entitled tiers; don't trust tier data in webhooks),
  Clerk and Outseta (plan in the token: fast but stale until expiry), Stripe
  Entitlements and Polar (features/benefits on products). Decisions: grants
  never in the sign-in token (the access check is the authority); thin
  webhooks ("changed, re-read"); per-app user IDs bound to the app's
  registration; grants computed, not stored.
- **Slice 2a (built, staging):** connected apps (`convex/connectedApps.ts`,
  `convex/httpConnectedApps.ts`). In Manage →
  Your app, the builder registers their app (up to three per community): an app id, a secret kept only as a
  hash and shown once, an optional webhook address (public https only). The
  app calls `GET /apps/v1/access?email=` on the Convex site with
  `Authorization: Bearer <secret>` and gets `{ allowed, tier, grants }` for a
  verified email (the same plain "no" for unknown, unverified and non-members).
  Wherever access may change (joining, a payment change, leaving, removal, a
  pod grant: `convex/connectedAppNotify.ts`), each app with a webhook gets a
  thin `access.changed` (Standard Webhooks signature, same id across retries,
  retried 1 min to 24 h) and asks again.
- **Slice 2b (built, staging):** the app reports its own sales
  (`convex/communityAppSales.ts`): `POST /apps/v1/sales` with
  `{ email, active, tier?, external_ref? }`, its latest word per email, no fee.
  A verified account with that email is let in (`accessSource: "app_grant"`);
  an email with no account waits and lands when that verified email signs in.
  Access is the union of every basis: a free or comped membership, a live
  Polynet subscription, an active app sale (the lens counts app sales; a
  Polynet lapse doesn't end access an app sale still gives; an app sale ending
  doesn't end access anything else gives). The access check's `allowed` is
  the lens's own decision; the tier shown is the highest held and the grants
  are all of them. An app sale never puts back someone who left, was removed,
  is on a payment hold, or is blocked.
- **Builder setup (built)** starts with Copy setup prompt before registration
  in Settings → Your app or at launch. The coding agent uses
  `polynet_connect_app` for the selected community. The request is scoped to
  the same signed-in manager for one hour and one new connection. A server
  app can register a SHA-256 fingerprint without handing the agent a key.
  The server checks its public app ID via `GET /apps/v1/connection`.
  `shared/appInstallPrompt.ts` owns this initial setup. The detailed prompts
  in `shared/connectedAppSetupPrompt.ts` and manual controls remain under
  Show options. The guide lives at `/docs/guides/connect-your-app`.
- **Link both ways (built):** a builder sets the app's address under Your app
  (`connectedApps.appUrl`, public https only); every member sees it in the
  community's left column (design v1, desktop and phone) through
  `listCommunityAppLinks`, which returns only name and address. The other way,
  a public invite links to `/c/<slug>`. Buyers already reported by a
  connected product use `/c/<slug>?intent=member&app=<app_id>` to reach
  chat through PolyNet's own session and membership check without checkout.
- **Door fixes (built):** someone who left while the app still reports their
  purchase sees Join (not a price) and comes back on it
  (`communityPublic.rejoinsOnAppPurchase`); removed members still need a
  manager. Signed-in non-members no longer see a Sign in that loops. The site's
  join card says "Already have access? Sign in" (ships with the next edge
  worker deploy). The left-column link appears as soon as the builder saves.
- **Plans include pods (built, Nov 13):** a plan is a price, grants and pods.
  Distribution Engineering on staging: Connect $47 (`de:connect`), Setter $197
  (`de:setter`), CRIS $297 (`de:cris`, and the agency pod once it exists). See
  pods-v0.md "Plans include pods".
- **Sell any plan at the door (built, Nov 13):** the community site's join card
  lists the base membership and every other plan on sale, each with what it
  includes, and checks out the one chosen (`plan` key on both checkout routes;
  a stopped plan is refused). The card lives in the community-site worker, so
  it goes live with the next worker deploy.
- **Changing plan (built, Nov 13):** members who pay Polynet monthly switch
  plans from "Your plan" in their community settings; Stripe's notice moves the
  plan, and its pods and grants follow. Members who bought in the app change it
  there.
- **Sign in with Polynet & direct plan checkout links (built, Nov 25):**
  Connected apps can register up to 5 exact OAuth 2.1 callback URLs (`connectedApps.redirectUrls`). Apps send users to `/oauth/authorize` with mandatory PKCE `S256` and exchange one-time hashed codes (`connectedAppAuthCodes`, 5-minute TTL, single-use atomic redemption, pruned daily by cron) at `POST /apps/v1/oauth/token` with `Authorization: Bearer psk_...`, receiving pairwise per-app `user.id`, verified `email`, profile, and live `access` (`{ allowed, tier, grants }`). Authorization and code exchange require a verified email, no active community block, and completed Polynet account setup (profile + current platform terms); both `/oauth/authorize` and `POST /apps/v1/oauth/token` re-validate that `redirect_uri` is still registered on the active app so removing a callback URL invalidates any pending codes immediately. Incomplete accounts are guided through `/onboarding` and returned directly to `/oauth/authorize`, and non-members who click "join first" on `/oauth/authorize` return straight back to `/oauth/authorize` after joining or checking out on `/c/<slug>` (preserving `plan`, `period`, and `app` across `/onboarding` as well). Direct plan checkout links (`/c/<slug>?plan=<key>&app=<app_id>`) pre-select the requested plan and bounce buyers straight back to the server-verified registered `appUrl` after checkout. Settings → Your app includes one-click copy-paste prompts for both Unified Gate (new apps) and Existing Apps, plus direct plan links.
- **Next:** slice 4 (Distribution Engineer live, both ways).

## Open questions

- Agent plan pricing (flat per community, or a base plus members served), which
  also unblocks the founder plan's paid half.
- Agency teams in Distribution Engineer: one workspace per buyer for now; seats
  later, as a grant detail.
- The member's home in this model ("your progress, your agent, your people")
  is a design conversation of its own.
