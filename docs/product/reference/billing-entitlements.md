---
id: product.reference.billing_entitlements
title: Billing and Entitlements
audience: builder, member, llm, operator
status: alpha-current
last_verified: 2026-11-25
---

# Billing and Entitlements

## Irreducible Model

Polynet has two live money rails:

1. Communities are free to create and run. Polynet-hosted AI is funded per community through two monthly tiers:
   - **Guide ($20/month per community):** reactive 1:1 chats, `@mentions`, active-thread follow-ups, and living memory, with a **$3/month** included AI allowance.
   - **Chief of Staff ($100/month per community):** everything in Guide plus proactive Daily Briefs, Member & Builder Check-Ins, unanswered-question auto-replies, and optional prepaid usage boosts (**$30 → +$20 AI** within a founder-set monthly safety cap, off by default), with a **$20/month** included AI allowance. Legacy `$79/month` subscriptions are grandfathered as Chief of Staff.
2. Polynet keeps a 2.9% application fee from paid-member community revenue across all tiers.

Founder AI plans are per-community, not account-wide. One subscription belongs to one community. Visibility, membership, roles, paid-member commerce, AI funding, AI allowance, and lifecycle remain separate canonical facts.

## Lifecycle And Community Operation

Community operation is resolved in this order:

1. Lifecycle: a community operates unless it is archived, regardless of payment, membership, or operator status.
2. Funding: only Polynet-hosted AI needs funding (the operator grant, or one correctly attached, paid-through Guide or Chief of Staff subscription). Community operation never does.
3. Membership and role: only after the community is operational do membership and role determine what a user may do.

Every community operates free; there is no per-community plan requirement. Hosted AI requires a funded Guide or Chief of Staff plan attached to that community. An owner may have at most **10 live unfunded (free) communities**; communities with their own paid AI plan are never capped, the operator is exempt, and archived communities do not count.

When a plan lapses or its cycle's AI allowance is spent, hosted AI pauses; nothing else changes. A past-due plan keeps the community operating while Stripe retries within the period, but hosted AI pauses until payment succeeds. Funding never mutates or deletes the community, memberships, visibility, content, or history.

## Creating A Community, And Adding An AI Plan

Creating a community needs no payment: Create Community goes straight to setup. A signed-in owner can add **Guide** ($20/month) or **Chief of Staff** ($100/month) for an existing community from the community's Guide settings (`startFounderSubscriptionCheckout`), and can switch tiers in place at any time.

The verified Stripe webhook creates durable paid subscription truth. Redirect success is progress UI only. The same subscription cannot be attached twice; replays are idempotent and cross-user attachment fails closed.

## Archive And Restoration

Archive is a lifecycle action, not a billing status. It immediately freezes ordinary runtime access and starts durable asynchronous billing cleanup. Cleanup completion is required before any restoration but grants no access by itself.

- An owner may restore an archived community without payment after cleanup. Hosted AI remains off unless a funded plan is separately current. A plan can't be bought for an archived community.
- The canonical operator may restore an operator-owned community after cleanup without simulated Stripe state.
- Every restoration increments `lifecycleGeneration`. Checkout and webhook evidence from an earlier generation cannot restore or mutate the newer generation.

## Hosted AI

Each monthly cycle includes up to **$3** (Guide) or **$20** (Chief of Staff) in combined raw provider cost for hosted AI inference and paid web research tools in that community. Chief of Staff owners can optionally enable prepaid **$30 → +$20 AI** usage boosts within a monthly safety cap. Before a paid provider call begins, Polynet reserves a bounded worst-case amount and settles the actual or bounded evidenced cost afterward. Missing pricing, ambiguous cycle state, inactive payment, or exhausted allowance fails closed.

The same funding kernel covers private community-agent conversations, direct `@mention` replies, active-thread follow-ups, and (on Chief of Staff) proactive briefs and check-ins. Members never provide community inference credentials. Community BYOK and requester ChatGPT are retired as authority; historical rows remain audit or migration evidence only.

The canonical operator grant derives only from one active `operatorRoles.owner` row. It creates no fake Stripe state and bypasses neither authorization, rate limits, usage receipts, nor provider-cost accounting.

The operator grant waives payment, not cost bounds. Each operator-funded community has a UTC calendar-month ledger (`operatorGrantUsageCycles`) with a `$20` raw-cost ceiling. Inference and paid tools reserve against it before provider start and settle actual cost afterwards; unknown provider usage consumes the full reservation. An exhausted month fails closed with `founder_usage_exhausted` until the next UTC month.

### Polynet home member allowance

In the platform-home community (`polynet`), each member other than the owner gets 25 agent turns per UTC calendar month. Private agent turns and direct community-agent mentions count; failed receipts, autonomous cognition, and retries of an existing receipt do not. The 26th turn fails closed with `platform_home_member_agent_limit_reached`. The Home page and chat notice show the reset date and invite the member to start their own community (free to build, Guide from $20/mo). The allowance and its prompt apply only to Polynet home; members of builder communities never see a Polynet upsell.

## Paid-Member Community Revenue

Paid-member pricing and payouts are independent from AI funding, but checkout requires an operational community:

1. The owner completes Stripe Connect payout onboarding, on an account that can take card payments directly. Checkout charges on the owner's account, so a payouts-only account (Stripe's cross-border `recipient` service agreement, e.g. Kuwait) doesn't qualify even when Stripe reports it ready (`canReceiveCommunityRevenue`).
2. The builder configures `paid_subscription` entry and an active price point.
3. A member enters through the community's join page and completes `community_join` checkout on the builder's connected account.
4. Provider/webhook verification creates the subscription lifecycle, membership, and access truth.
5. The connected account owns the customer, subscription, charge, processor fee, and payout. Polynet keeps its 2.9% application fee.

A founder can save a monthly offer during setup before Stripe is ready. Joining stays paused and the community stays unlisted until the owner activates the offer or switches to free admission with approval. An existing paid offer keeps its price if the seller becomes ineligible. The public page pauses paid joining and checkout returns `community_checkout_unavailable`.

In **Settings → Plans and pricing**, select the country where the business is registered. If a new Express account there would support only payouts, Polynet explains the limit before opening Stripe and prevents creation for paid membership. An existing account can still be managed. Where available, connecting an eligible Standard account follows its own Stripe verification.

Enter USD prices with up to two decimal places. New base membership prices range from $0.50 to $99,999.99. Other plans and paid pods range from $1 to $10,000 per month. Stripe can impose further limits based on the settlement currency. Invalid prices leave the saved offer unchanged.

Stripe processing fees are separate from Polynet's 2.9% application fee. A community can collect member revenue while hosted AI is off. An archived community cannot start new member checkout.

For memberships and paid pods, a partial refund keeps paid access unless the subscription itself ends. Once successful refunds cover the full charge, paid access ends. Pending and failed refunds do not count. If the guest has yet to sign in, the completed checkout identifies the seller, customer and subscription for fee reconciliation. Each successful refund returns the corresponding share of Polynet's fee to the seller. The calculation uses the cumulative amount refunded and credits any fee already returned, even when Stripe delivers notices out of order or more than once.

A full pod refund also stops its Stripe subscription. A full membership refund can leave renewal on. If paid access is on hold after a refund or dispute, the payer can still choose **Stop renewing** in personal Billing and confirm. This keeps paid access on hold. Payment links and direct status checks are unavailable during the hold. While that membership can still renew, the join page directs the payer to Billing and blocks a second subscription. A newer verified payment or a won dispute can restore access under the community’s normal rules.

### Joining from a private offer

If a community requires a connected app to approve purchases, start in that app and sign in to Polynet with the same verified email. Only the approved plan appears. An invitation lets you review the price. Access starts after Polynet confirms the payment.

If checkout is interrupted, return to the original offer with the same account. An open checkout can resume. If you have already paid, open your membership or check **Settings → Billing** before trying again. The membership page links to the connected app, group, courses and events.

For the owner, requiring app approval applies to new purchases across the community. It closes guest checkout, other paid join links and plan switching. Existing members keep their purchased benefits. Stopping sales leaves those other purchase paths closed.

### Managing a membership or paid pod

In **Settings → Billing**, members can see each subscription, its price and its last recorded billing period. Payment emails link to this page. A member can still check an expired payment while their membership is active. Opening Billing never grants access to community content. Founder AI plans have separate controls.

- **Fix payment** opens the original unpaid invoice on the community's Stripe account. **Manage payment** opens the Stripe payment method form when there is no open balance and the account supports it. Neither action creates a subscription. If Stripe is unavailable, check the status before trying again.
- **Check status** reads the subscription directly from Stripe. The server verifies ownership, the connected account and the current subscription. A changed payment or refund takes precedence over an earlier read. PolyNet rechecks a delayed past-due notice before showing an outstanding bill again. Returning to the app alone never restores access.
- **Stop renewing** asks for confirmation. A community cancellation stays pending until Stripe confirms it. After failed retries the member can try again. A paid pod has its own cancellation and invoice. Stopping renewal does not settle a balance. Leaving a free community takes effect immediately.

For Stripe community memberships, the community and connected apps use the same end date. Renewing active and past-due subscriptions allow up to 48 hours after the last paid term for delayed renewal notices. A failed renewal keeps that date and the existing tier, even when Stripe reports the next billing cycle. A scheduled stop ends access at the recorded end, with no extra time. Missing dates, terminal cancellations and revoked payments grant no paid access. An independent valid grant can still allow entry. An open subscription continues to block duplicate checkout while its status is checked.

## Legal Acceptance

New and returning users must accept the current Terms of Service and Privacy & AI Data Policy before protected platform use. Prior acceptances remain immutable historical evidence.

## Rules

1. Redirects are UX only; verified provider/webhook state is authoritative.
2. Archive always wins over commercial and access state.
3. Communities operate free unless archived.
4. One Guide ($20/mo) or Chief of Staff ($100/mo) subscription attaches to one community.
5. Operating free grants platform operation, not hosted AI.
6. AI plan funding never widens member permissions.
7. Restoration is cleanup-gated, generation-fenced, and idempotent.
8. Paid-member revenue always uses the 2.9% application fee.
9. Community BYOK and requester ChatGPT authorize no community AI execution.
10. Historical financial and legal evidence remains auditable.

## Common Mistakes

- treating a successful redirect as entitlement
- checking payment before lifecycle
- making community operation depend on AI funding
- allowing payment or operator status to bypass archive
- storing a second `suspended` flag instead of resolving current truth
- mutating membership or visibility when AI funding lapses
- restoring an archived community before billing cleanup completes
- allowing a stale checkout generation to restore a community
- letting frontend state reconstruct backend authority
- reviving community BYOK because historical credential rows still exist

## Related Concepts

- `community`
- `community-lifecycle`
- `entitlement`
- `membership`
- `join-page`
