# Auth + Money + Access Matrix (Canonical Contract)

Status: active
Last verified: 2026-08-06
Scope: community lifecycle, Builder funding, paid-member commerce, and provider-cost evidence

## 0) First Principles

Polynet has two money rails:

1. `$79 / month / community` for the Agent plan (Builder in code): Polynet-hosted community AI. Communities themselves are free.
2. A `2.9%` Polynet application fee on paid-member community revenue.

Lifecycle, Builder access, membership, visibility, member commerce, and AI allowance are separate facts. One backend resolver composes them. Frontend state and redirects are never authority.

## 1) Authority Matrix

| Community state | Ordinary platform | Hosted AI | Restore authority |
|---|---:|---:|---|
| Active, no Agent plan | yes | no | not applicable |
| Active, active attached Agent plan | yes | yes | not applicable |
| Active, past-due Agent plan | yes | no | not applicable |
| Archived | no | no | owner, after archive cleanup, without payment |
| Active operator-owned | yes | yes | not applicable |
| Archived operator-owned | no | no | operator, after archive cleanup, without simulated payment |

Archive is the outer authority boundary and always wins over payment, grandfathering, membership, role, and operator status.

## 2) Stored Truth And Resolution

- `communities.lifecycleStatus` and `lifecycleGeneration` are canonical lifecycle truth. A missing legacy lifecycle value normalizes to active generation zero; malformed values fail closed.
- There is no per-community commercial mode: every community operates unless archived (`builderAccessMode` was retired Nov 7).
- `founderSubscriptions` is provider-backed payment evidence. It funds hosted AI for a community only when it is attached to that exact community and owner, has a granting status, and remains inside its paid-through period.
- `operatorRoles.owner` is the only complimentary Builder authority. No email allowlist or fake subscription is valid.
- Membership, roles, visibility, price points, and Stripe Connect readiness remain separate stored truths.
- Funding loss never deletes or rewrites community data, membership, visibility, or history.
- An archived generation can be restored only after its billing-cleanup job completes. Restoration increments the generation, so old checkout and webhook events cannot revive later state.

## 3) Founder Funding

- Every community operates free unless archived. Polynet-hosted AI requires the community's Agent plan.
- Creating a community needs no payment; an owner may have at most 10 live communities created free (the operator is exempt, and a community created with its own Agent plan is never capped).
- Each active Builder cycle includes up to `$20` raw GPT 5.6 Luna model cost for that community.
- Joining requires no extra profile form. `ensureStarterProfile` fills missing fields from a valid provider name or a stable editable neutral name, plus a unique handle derived from the public name. Email addresses and their prefixes are never used to generate the starter identity. A photo and bio are optional. Existing choices stay intact.
- The setup form and submission both use `getAccountSetupIdentityMissingFields` for display name, valid handle and current legal acceptance. The form also checks handle availability. Clicking Join (free, approval or paid, in Studio or on a site) under "By joining you agree to Polynet's Terms and Privacy & AI Data Policy" records acceptance of the current versions (`acceptCommunityJoin`, source `community_join`). Setup only blocks joining if something beyond the terms is still missing (`accountSetupBlocksJoining`). Accounts made before this get the same starter profile from `backfillStarterProfilesInternal`, run once per deployment.
- Paid joins (Nov 5, membership redesign; cash first): payment comes before signing in. On a community site, Join goes straight to Stripe for anyone. A buyer not signed in gets a checkout with no owner; Polynet keeps only the SHA-256 of a secret that the paying browser holds in an HttpOnly cookie on the twin (`__Host-polynet_buyer_<checkout hex>`), plus the email they gave Stripe. The payment becomes an account's when that browser signs in (Finish carries the secret from the cookie), or when an account whose email is verified and matches signs in (`attachPaidCheckoutsForVerifiedEmail`), whether at payment time or later. Attaching accepts the terms, and if Stripe has confirmed, it settles. A signed-in buyer's checkout is theirs from the start, and someone already in (member or owner) is refused before checkout (`already_member`, 409). Stripe's verified notice settles a paid checkout (`syncPendingCommunityCheckoutSubscriptionInternal`; `checkout.session.async_payment_succeeded` for delayed payments). The site's Finish also asks Stripe directly (`confirmCommunityCheckoutWithStripeInternal`), so the member never waits on the notice. This is provider verification, not trust in the redirect: the server retrieves the Checkout Session from Stripe's API on the founder's connected account, counts it only if it is `complete`, paid and carries this checkout's id, and then runs the same sync the verified webhook runs (`syncCommunityCheckoutFromStripe`). The return URL itself still grants nothing. A refund or dispute on a payment not granted yet blocks it (`communityHold`); a won dispute lifts that block, a refund doesn't. If the buyer already pays for that community (two tabs, or paid again before signing in), the second subscription is cancelled and refunded in full, platform fee included (`refundDuplicateCommunitySubscriptionInternal`, retried for about a day), and never overwrites the first. Checkouts with no owner are limited per 10 minutes: 3 per visitor (a hash the edge keys from their address; the address itself is never stored) and 100 per community, so one visitor can't use up a community's checkouts. Someone blocked from the community who pays before signing in gets the payment attached to their account, marked `buyer_blocked`, never granted, and cancelled and refunded in full.
- One record per paid join: the checkout. The notice grants from it (`grantCommunityCheckout`) and stamps `membershipGrantedAt`, so a notice Stripe sends again changes nothing, even after the member leaves and rejoins. The site's Finish only reads it: "succeeded" means paid and in (Studio's own return, `finalizeCheckoutSession`, is deleted with Studio's checkout, Nov 6). No purchase claims are created (Nov 5); the claim functions went Nov 6, and the old rows, the checkouts' claim codes and the `purchaseClaims` table itself went Nov 7.
- No rug pulls: changing a community's price creates a new price point and retires the old one for new joins; it never touches an existing member's subscription, which stays on the price they joined at. Members on different prices coexist; access depends only on a paid subscription, not on its price (`communityPriceLock.test.ts`).
- A paying member who leaves keeps access through the period they paid for: leaving marks their community subscription `cancel_at_period_end` and tells Stripe not to renew; Stripe's notice at the period's end ends it (Nov 5). The request is remembered on the subscription (`cancelRequestedAt`): a failed Stripe call is retried with growing gaps for about a day, and a renewal Stripe reports after the member left is re-cancelled rather than reopening billing. A member who doesn't pay is out immediately.
- `active` and `cancel_at_period_end` grant only through the paid-through timestamp. `past_due` grants no hosted AI (`founderSubscriptionStatusGrantsAccess`). `canceled`, `ended`, expired, revoked, ambiguous, or malformed state fails closed.
- Archived communities restore free after cleanup and return without AI unless an Agent plan is separately active. A plan can't be bought for an archived community.
- Community BYOK and requester ChatGPT are not authority for community AI. Historical records are audit or migration evidence only.

## 4) Paid-Member Commerce

- `paid_subscription` communities use current price points and `community_join` checkout.
- Stripe Connect owns member customers, subscriptions, charges, processing fees, and payouts.
- Polynet's application fee is always 290 basis points.
- Member checkout requires an operational community. A community may collect member revenue without hosted AI; an archived community may not start checkout.
- Full refunds and opened disputes revoke or suspend member access through backend lifecycle state. Successful refunds reverse the cumulative proportional application fee idempotently.
- For a granted native membership, issue a refund in Stripe. A settled full refund ends access from that payment. For a refund only, leave the renewal setting unchanged. To end service, the connected seller selects Plans → Payments → Review refunds and confirms the stop for the matching member. The payer can also stop renewal in personal Billing. Both see pending, failed or confirmed outcomes. Only Stripe confirms a stop. Partial refunds, disputes, guest checkouts without a grant and external sales never enable this seller action.
- On the community checkout return, only the matched buyer can see a confirmed refund before membership (`refunded`). Other holds and purchases without current access return `inactive` and point to Billing and support. Neither offers another payment. Only an expired unfinished checkout offers a restart. An unmatched return reveals no payment state.
- The sign-in redirect skips optional font loading so an interrupted preload cannot restart sign-in. WebKit can cache a failed module across reloads on both the community invitation and the checkout return. Before the guarded reload, the page refreshes up to four failed local build files without sending credentials or a referrer. If loading still fails, “Refresh” on the invitation or “Check again” after payment retries the same page in place. Neither step creates a checkout or grants access.
- After `npm run build`, run `node scripts/checkout_return_browser_proof.mjs` and repeat with `--webkit` to check the sign-in handoff and recovery from a missing app file offline.
- Tiers (Nov 12, one door, `convex/communityTiers.ts`): a membership holds one tier at a time; each tier gives grants a connected app reads. The community's existing price is the base tier and the only price Settings, the doorstep and checkout read unless a tier is named; a tier's prices carry `tierKey`. Grants are computed from the membership's own price and its pods when asked. Tier changes and app checkout come in later slices. Plans include pods (Nov 13, `convex/communityPlanPods.ts`): a plan's holders have a seat (reason "plan") in each pod it includes; seats carry reasons (host, paid, plan) and stay open while any holds.
- Connected apps (Nov 12, one door, `convex/connectedApps.ts`): a builder's own app reads what a person has in its community (`GET /apps/v1/access?email=`, the app's secret; verified emails only; non-members, unknown and unverified emails get the same "no"). Grants are never put in a token: the check reads billing when asked, and a signed `access.changed` webhook tells the app to ask again. The commission follows the checkout: Polynet's checkout pays 2.9%; sales an app reports from its own checkout (`POST /apps/v1/sales`, `convex/communityAppSales.ts`) pay nothing. A membership is entitled while any basis holds: a free or comped membership, a live Polynet subscription, or an active app sale (`hasActiveAppGrant`, read by the lens). A Polynet lapse keeps a member whose app sale is active; an app sale ending keeps a member something else lets in. App sales never re-admit someone who left, was removed, is on a payment hold, or is blocked.
- Bundles: the authenticated server access check with `source=polynet` returns only grants on the matching, active PolyNet-billed subscription, plus an app-scoped member ID and period end. Unknown emails, blocks, holds, expired periods, comps and app-only grants do not prove a purchase. The default access check still returns the union.
- Paid pods (Nov 12, [pods spec](specs/pods-v0.md)): a pod's monthly price is charged **on top of** membership, as its own subscription on the builder's Connect account with the same 2.9% fee (`convex/communityPodPayments.ts`, table `communityPodPayments`, kept apart from `communitySubscriptions`). Signed-in community members only. Stripe's verified notice (or Polynet asking Stripe on return) puts the payer on the pod room's access list; an ended subscription takes them off. Active, past due and stopping at period end keep access, as for communities. A price change is for new joins only. One checkout per member and pod: it is reserved in one transaction (two tabs share one Stripe checkout) and reused while open (35 minutes, over Stripe's 30-minute minimum); a full pod refuses checkout. A payment that can't let its payer in (the community was archived, they left, the pod closed, or they already pay for that pod) is never granted: it ends and `refundDue` stays on it until Stripe has cancelled and refunded in full, retried hourly whatever the status. A full refund or an opened or lost dispute ends that pod's access and cancels its subscription (a won dispute doesn't reopen it; the member can join again); Polynet's fee is reversed on a pod refund exactly as for a community one (the refund path recognises pod payments). One rule stops pod billing: a pod payment is reachable while the community runs, the member is active, the pod's room is open and they are on its list under their current membership. The code that may end access (leaving, removal or ban, a lapse or payment hold, a host taking someone off a pod, archiving) schedules that check at once for the people affected; an hourly pass over every paying row is the safety net (`sweepUnreachablePodPaymentsInternal`). Unreachable: cancelled keeping what was paid, or cancelled and refunded in full if the payment never let them in; someone put back before the check runs keeps paying. Unpaid checkouts are marked expired a day after Stripe closes them. Leaving a paid pod (`leavePod`) tells Stripe to stop renewing and keeps access to the end of the paid period, as leaving a community does; with no payment, the member is off the pod at once. A failed pod payment sends the same billing email as a community, naming the pod. A grant stops at once when the membership does (it is bound to the membership's activation).

### Founder-hosted pages

The shared `communityOffers` projection lists only public Stripe Connect
offers. Check `checkout.status` in `builder/plans.json` or the confidential
app doctor. External, paused and app-approved offers never produce a public
native checkout link. For an app-reported sale the bound server must verify
the separate buyer preflight. A successful provider sync is only evidence
of the last import.

`app.join` uses the same hosted checkout and membership checks as `/c/<slug>`.
Its fragment carries public PKCE parameters for the registered app in this
community. Only the original site holds the verifier and private continuation.
The hosted page can resume its own OAuth consent screen for 30 minutes.
Returning members sign in without another payment. Payment redirects, links
and cached plan data never authorize access. See the
[landing guide](product/guides/build-a-connected-member-app.md).

### External checkout through a connected app

- The owner of an open or paid community can create a new named plan bound to one active confidential app. The owner confirms closure of new native paid joins and plan switches across the community. A native exclusive checkout is mutually exclusive. The saved external plan has grants, one hidden restricted pod without separate billing and no price. It cannot be converted, reassigned or sold by join link. Stopping sales retains the binding for renewals and cancellations and preserves the selected checkout policy.
- Setup reuses prior-session review. Pending joins and completed but unsettled purchases block activation until resolved. Only an exact Stripe-confirmed expiry may be reconciled locally. The closure and plan commit together. Checkout insertion rechecks closure. Old billing, refunds, cancellations and access remain independent.
- `POST /apps/v1/checkout` with `external` checks the live app, exact plan, grants and pod, closure and verified buyer conflicts. A new email may purchase before signup. A known unverified or ambiguous email cannot clear. A block, removal, hold, owner, existing purchase or unclaimed sale prevents clearance. No approval is written. The caller must verify both the app ID and echoed terms, and serialize charges in its own system.
- For the bound app, `POST /apps/v1/sales` requires original event milliseconds on every current-state report. An older event or replay is inert. An inactive report wins a tie. One app and email represent one state. Other apps, comped rights, native subscriptions and independent pod seats survive cancellation. Only uniquely verified accounts claim unassigned grants. Cancellations follow the original account across email changes. External grants never enter `source=polynet` or fund a workspace.

### One checkout per community

- New paid memberships use Stripe Connect, external Stripe or Whop. Connect remains the default. Switching to an outside provider atomically closes new native paid joins and plan switches after the same prior-payment checks. Current subscriptions, existing grants and renewals continue. Stopping the outside offer never silently reopens native checkout.
- Additional outside plans must use the same provider and sync method. The community owner may bind one confidential reporting app or sync offers directly. DE Builder uses its existing app contract exclusively. A direct import cannot run alongside an app-bound plan. Stale mixed-checkout requests are rejected.
- The owner can import a recurring Stripe price or Whop variant with encrypted credentials. Read-only GET requests use fixed API hosts. Signed notifications on `/billing/external/<source id>` trigger reads only. Refresh, webhook delivery, credential replacement and scheduled work share a revision check. Only a full scan retires missing purchases. Failed reads retry. A disconnect erases the credentials and removes just that source’s grants in batches.
- Whop uses the Convex deployment URL, independent of the client and Stripe mode. Only `quick-porcupine-949` can read `sandbox-api.whop.com` and only `wry-hawk-715` can read `api.whop.com`. Unknown deployments block the connection before sending credentials. The owner sees the selected environment in Plans. The encrypted connection includes that environment, so a restored connection cannot send credentials across environments. Test membership reads do not confirm a merchant payout.
- A grant is keyed by the source and subscription or membership ID. Only a unique verified Polynet email attaches a buyer, and an attached purchase never transfers on email change. Independent rights survive a cancellation. These rows cannot fund an app or be reported as a native subscription. See [provider rules](product/guides/connect-your-app.md#sync-stripe-or-whop-without-writing-code).
- Connecting an existing Standard account for native checkout is separate from importing outside sales. It requires the platform Stripe Connect client ID (`STRIPE_CONNECT_CLIENT_ID` or `ARX_STRIPE_CONNECT_CLIENT_ID`) and the registered OAuth callback `https://www.polynet.ai/stripe/connect/callback`. An existing Express seller cannot be replaced by this flow.

### Private checkout through a connected app

This is opt-in for a paid community. Setting `PRIVATE_CHECKOUT_APP_ID` on Convex only makes a setup option available to its owner. Saving a new named monthly plan with grants, an included restricted pod and the matching confidential app records the exclusive checkout policy. The app needs its secret, return URL and signed webhook. Setup refuses pending joins and unclaimed payments. The owner's reconciliation may mark an unpaid session expired only when Stripe on the original account confirms its identity and expiration and the local binding is unchanged. It never cancels a session at Stripe.

- This policy closes other native paid joins, guest payment and in-place plan changes for the community. Existing plans, billing management and prior app grants remain available. An outside sale cannot grant the exclusive plan. Removing the setup variable or stopping sales cannot silently reopen other checkout paths.
- The selected server calls `POST /apps/v1/checkout` with its app secret and the verified buyer's email. An email-only query checks for an outstanding purchase. To request approval include `approve` with the exact tier key, amount in minor units, currency, grants and a short deadline (`before`, Unix milliseconds, at most two minutes ahead). Check the responding app ID and explicit result. Only `clear` permits a separate direct sale. Only `approved` or `resume` continues to the native join page. Hold sales on unresolved, pending, held or unavailable results.
- The 15-minute approval is bound to this community, app, verified email and price. The native buyer must sign in. Approval is consumed atomically with checkout insertion. Retry resumes only the same buyer's confirmed open Stripe checkout. Time alone never releases a bound payment attempt. Neither approval nor a return URL grants membership. The original verified payment and community access checks still apply.
- Authenticated `source=polynet` responses can include `monthly_funding` for a verified monthly subscription. Its start and app-scoped reference identify one funded period. Use `period_end_ms` for funding and `access_until_ms` for access. Grace never issues another allowance. The reference excludes provider IDs from the response.
- Operators can use `communityCheckoutApproval:reviewPrior` for read-only setup checks and `privateCheckoutEvidence:initialPayments` for a bounded review of gross first invoices and matched referral evidence. These internal operations provide no billing or access authority. Keep individual results private.
- During setup only, `privateCheckoutEvidence:reviewSeller` reads the active platform owner's own Express seller for the selected app and community. It returns available business and company names, public website domain, default statement text and card prefix, and the default bank name, status and last four digits. These are account defaults. Check the first actual receipt and settlement independently. An ambiguous or unavailable payout destination needs confirmation in Stripe. This check changes no settings.

For signed-in destination-charge joins created before August 2026, the original Stripe session belongs to the platform. Prior-session review requires the same accountless historical price, community, period and provider price plus matching Stripe metadata. A current checkout with a missing seller or a failed connected-account read stays unresolved. It cannot fall back to the platform. The historical check never starts or resumes checkout.

## 5) Canonical Files

- Builder constants and compatibility class: `shared/founderPlan.ts`
- Community lifecycle: `shared/communityLifecycle.ts`
- Composed operational authority: `convex/communityBuilderAccessCore.ts`
- Archive and restoration: `convex/communityColdArchive.ts`
- Builder payment lifecycle: `convex/founderBilling.ts`
- Community access: `convex/communityCore.ts` — `resolveCommunityLens` is the one answer to who someone is in a community and what they may do (can the community run, blocked, entitled, relation held now, powers). The chat, manager and moderator gates and Studio's access bundle wrap it; `scripts/one_community_lens_proof.ts` fails on access re-derived elsewhere.
- Member commerce: `convex/communityCommerce.ts`
- Legal version authority: `shared/legalDocuments.ts`, `convex/legalAcceptances.ts`

## 6) Drift Gate

Any lifecycle, money, or entitlement change must update this matrix and the billing reference together and prove:

- archive always wins
- one qualifying subscription attaches to one community
- platform access is independent from hosted AI funding
- restore authority is generation-fenced and cleanup-gated
- payment redirects grant nothing
- exactly one 2.9% paid-member application fee remains
- historical financial and legal evidence remains auditable
