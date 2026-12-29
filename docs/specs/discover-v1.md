# Discover (v1)

Status on 2026-11-16: the list and the page are built (design v1). The
classic layout keeps its old Discover panel until it is deleted. Mock:
`/design-lab?page=discover` on staging (`&phone=1`, `&many=1`).

## What it is

One page where communities are listed, for someone looking for one to join.
Nothing fancy: a grid of cards, search once there is enough to search.

## Where it lives

- Signed in: a page of the community you are in, `/c/<slug>/discover`, reached
  from the community switcher. The community's left column stays as it is,
  with nothing picked. Opening it is a history step.
- Signed out: the same cards in the public frame at `/discover`. A signed-in
  member who opens `/discover` is moved into their community's frame.
- Someone in no community yet keeps the simple left column.
- No right panel.

## What is listed

Published, active communities that look finished: a banner and a one-liner
(`communityLooksFinished` in `convex/communityPublic.ts`). Most recently
active first. A host whose published community is missing either is told so
in the community's settings.

## What a card carries

`communityPublic:listPublicDiscoverCommunities` sends, per community: name,
one-liner, banner, avatar, the plan's price, how you get in, and (Nov 16):

- `host`: the owner's name and face.
- `member_count`.
- `last_active_at` and `posts_this_week`: posts by people in channels open
  to every member, in the last seven days, counted up to 50. Never the
  guide's own posts, a removed post, a private talk with the guide, or a
  pod's room.

On the card: a post in the last 24 hours reads "Active today"; otherwise the
week's count ("9 posts this week"); a quiet week shows nothing. Prices are
neutral; an approval community reads "Free · ask to join".

A paid community without a sellable base membership shows “Paid joining paused”.
Discover and the public funnel omit the price until the join page can take direct
payments again. The saved price, admission rule and existing access do not change.

## The page

New communities first, three across. The ones you are in are a quiet row
last ("You're in"), each opening the community. Then "Don't see yours? Start
a community". Search appears past eight communities. On a phone: one card per
row. A card opens the community's landing page (`/c/<slug>`).

## Public community page

The shared link and Discover both open the same responsive offer. The header
uses the community's avatar and name. A saved public theme takes precedence
over the app theme and defaults to light when neither has been set. Toggling
the public page does not overwrite the member's workspace preference.

The desktop gallery leads with the banner. On phones an available intro video
comes first, with thumbnails and membership facts above the join action.
Playback starts only on request. The gallery uses the community banner and
covers of live courses with visible lessons. Missing covers use fallback art
in the catalog. The Polynet intro and Eon City artwork are bundled public
media keyed by community ID. They are independent of the founder settings.

The map sits above the desktop membership card and below the introduction on
phones. It uses the in-app renderer with only public course titles and counts
(3–200 lessons). No member graph is queried. Guide previews show published
course summaries. Communities without supporting content omit those sections.

The membership card overlaps the gallery on desktop. It uses public counts and available capabilities for
free communities, and the selected plan's inclusions for paid offers. Empty
sections are omitted. Course tiles expand only the public summary. A paused
paid offer keeps sign-in available and hides standalone membership price lines.

Join community and Request access take signed-out visitors through the sign-in
gateway with the original query and join intent. Existing member sign-in does
not add join intent. Paid checkout, post-payment sign-in, recovery, direct
tier links and connected-app returns continue through the existing gate.

### Changing the invitation address

The owner edits the address in General and selects **Change address**.
Leaving the field or editing another setting keeps the existing address.
Starting with this release, each replaced address stays with that community,
including through archival. An owner can return to a previous address.
A public invitation to any saved address leads directly to the current one
with the plan, billing period, attribution, sign-in intent and checkout or
connected-app return parameters intact. Discover continues to list only
the current address. An archived community stays closed at every address.
