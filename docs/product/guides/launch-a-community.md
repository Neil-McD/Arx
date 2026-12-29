---
id: product.guide.launch_community
title: Launch a Community
audience: builder, llm
status: alpha-current
last_verified: 2026-12-29
---

# Launch a Community

## Goal

Create one join page that shows visitors how to become members.

## Setup Checklist

1. **Name your community.** Check the suggested address. A picture and banner are optional for a link-only launch.
2. **Choose how people join.** Describe the community and select free with host approval (the default), free with instant join, or paid membership at a monthly USD price. Choose **List it in Discover** separately. Listing needs a picture, banner and one-line description.
3. **Check the invitation and share.** Review the visitor preview and admission rule. Select **Copy link** to share the join page, or **Open community** to continue setup. AI and app setup is optional.

## Community Identity

The community identity should answer:

- what the community is called
- who it is for
- what problem it solves
- why the agent and community are useful together

Keep the profile copy concrete. Avoid vague claims like "collaborate better"
unless the specific workflow is obvious. The join page is generated from this
copy, so it is the public explanation people see before joining.

## Visibility

Polynet uses two visibility states:

- `Published`: listed in Discover and publicly viewable according to product
  surface rules
- `Unlisted`: distributed by direct link

Visibility is not access. A published community can still require membership,
approval, payment, or entitlement.

## Join Page

The join page (`/c/<slug>`) is the shareable public entry surface.

Use its link in:

- YouTube descriptions
- social posts
- email
- direct messages
- paid acquisition
- community invites
- your community site or website

The join page explains the community and routes the person into sign-in, join,
approval, or checkout. It does not grant the real community surface by itself.

## Access Setup

- **Free with host approval** shows **Request access**. You decide who gets in.
- **Free with instant join** shows **Join community**. Anyone eligible with the link can sign in and join, including people who receive a forwarded link.
- **Paid membership** shows the price and billing period on the join button. Members need a verified payment to enter.

## Paid Launch Setup

If the community collects money, the builder should be able to explain the
offer in one sentence:

Members pay for access to `people + community knowledge + the community agent + ongoing value`.

Before sharing a paid join page:

1. confirm the paid member promise is concrete
2. configure the paid access path
3. confirm checkout can create backend entitlement
4. confirm payout readiness is visible and provider setup is not blocked
5. confirm the public copy matches the actual member experience

Do not launch paid access if the community cannot explain what members get
after checkout.

## Launch Test

Before sharing the join page, test:

1. signed-out join page view
2. sign-in from the join page
3. join or checkout path
4. approval path if enabled
5. member can enter the community
6. member can read and post in chat
7. member can view resources
8. member can talk with the community agent on the Agent page
9. an @mention of the agent gets a reply without builder authority
10. paid access creates entitlement after provider verification
11. payout readiness is clear for the builder

## Rules

1. Published communities can still be gated.
2. The join page is the canonical public entry surface.
3. Membership is required for the real community surface.
4. Payment redirects do not grant access until verified.
5. Keep the initial setup narrow and useful.
6. Do not describe an unlisted community as a separate private visibility state.
7. Keep branding and public copy aligned with what the community actually offers.
8. If charging money, make the paid outcome obvious before checkout.

## Common Mistakes

- Treating the join page as the member area.
- Assuming published means open access.
- Publishing before testing the actual join flow.
- Configuring paid access before the builder understands the member value.
- Overwriting owner-controlled identity and publishing decisions through delegated roles.

## Related Concepts

- `community`
- `join-page`
- `entitlement`
- `role`
- `billing-entitlements`

## If your launch is interrupted

The web form saves your description, listing request and offer when it creates the community.
Free communities use host approval unless you select instant join. You can change that in Members → Who can join.

If you choose a monthly price before payouts are ready, joining stays paused and the community
remains unlisted. Open the community and go to Settings → Plans and pricing. Finish payout
setup and activate the saved price, or explicitly switch to free membership with approval.
Once ready, enable Discover in Settings → General if you want a listing.

The launch screen checks the saved offer against the public page before showing the invite.
Use Check again if it cannot verify the price or admission rule. Opening your community
to continue setup does not discard a pending price.
