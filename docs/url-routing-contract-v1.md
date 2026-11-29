# URL Routing Contract v1

## Goal

Define one simple, durable URL grammar for Polynet so future work on communities, users, apps, and public join pages does not improvise route structure.

The web route-access boundary implements this contract through one canonical
projection after authentication bootstrap.

## First Principles

A URL should answer only three questions:

1. What kind of thing is this?
2. Which specific thing is it?
3. Which page or view of that thing is it?

If the URL does not answer those clearly, routing drifts.

## Current Model

Today the app uses pathname as the canonical route contract.

Current canonical/pathname routes include:

- `/`
- `/login`
- `/onboarding`
- `/discover`
- `/docs`
- `/settings/profile`
- `/settings/account`
- `/settings/billing`
- `/settings/appearance`
- `/c/:slug`
- `/c/:slug/chat`, `/c/:slug/chat/:channel`
- `/c/:slug/chat/:channel/:thread` (a thread open; General is `/chat/general/:thread`)
- `/c/:slug/knowledge`, `/c/:slug/knowledge/:course`
- `/c/:slug/knowledge/:course/:lesson` (a lesson in a course)
- `/c/:slug/knowledge/guide`, `/c/:slug/knowledge/brain` (What your guide knows, the community brain)
- `/c/:slug/events`
- `/c/:slug/members`, `/c/:slug/members/:membershipId`, `/c/:slug/members/requests`
- `/c/:slug/inbox`, `/c/:slug/inbox/:conversationId`
- `/c/:slug/events/:event` (the event picked on Events; one time of a
  repeating event is `<event>_<start>`)
- `/c/:slug/discover` (Discover, as a page of the community you are in; `/discover` is the public address, and a signed-in member who opens it is moved here by a history replace)
- `/c/:slug/pods` (the Pods page)
- `/c/:slug/pods/:pod` (a pod's own address: its room for someone in it, its outside page for a member who may see it, not found otherwise; the room itself is `/c/:slug/chat/:pod`)
- `/c/:slug/settings`
- `/c/:slug/home` (Home, the community's guide page)
- `/c/:slug/home/talk` (Home with the conversation with the guide open)
- `/c/:slug/browse` (the community's list of channels and pages; the phone's middle tab)
- `/c/:slug/workflows` (going with member workflows)
- `/c/:slug/analytics`
- `/claim`

## Canonical Direction

Polynet should have four route classes:

1. Platform routes
2. Public entity routes
3. Internal operating routes
4. Transactional routes

## Route Authority Boundary

Route parsing never grants access. After authentication bootstrap, one
route-access projection classifies the requested URL as:

- public;
- member entry;
- authenticated platform;
- community-authorized;
- community-preview-authorized;
- operator-authorized; or
- legacy migration entry.

Signed-out users may render only `/`, `/discover`, `/login`, `/c/:slug`,
`/terms` and `/privacy`. Signed-out `/discover` renders the public
Find page (published communities only, each linking to `/c/:slug`) with no
product chrome; signed-in members get Studio's Discover at the same URL. Other
signed-out authenticated-platform routes replace the URL with `/`. Signed-out or unauthorized community-operating routes replace the URL
with `/c/:slug`.

While authentication or scoped authority is unresolved, the web renders a
neutral hold instead of application chrome. Redirects are UX only; cloud
session, membership, entitlement, and operator checks remain authoritative.

## Platform Routes

These are top-level application destinations:

- `/discover`
- `/settings/profile`
- `/settings/account`
- `/settings/billing`
- `/settings/appearance`

They require an authenticated session, except `/discover`, which signed-out
visitors see as the public Find page. Other direct signed-out navigation returns
to `/`; merely encountering `/onboarding` must not initiate authentication.

The retired `/settings/partner` and `/settings/partners` paths are compatibility
aliases that resolve to `/settings/billing`; the retired `/settings/agent`,
`/settings/integrations` and `/settings/skills` paths resolve to
`/settings/account`. None of them is a page identity.

These should represent actual page identity.

## Public Entity Routes

Use explicit namespaces.

### Communities

- `/c/:slug`

The community's one link: its landing page in the app (`WebCommunityLandingPage`,
Nov 13; backend `convex/communityLanding.ts`). Anyone, signed in or out, sees
the community (banner, logo, name, one-liner, host, members, the guide, about,
courses, public upcoming events, its connected app, plans) and one join card:
Join (open), Ask to join (approval), or a plan, paid cash first (Stripe, then
sign in; a signed-out buyer's browser keeps the checkout's secret so signing in
claims it, and a verified email match claims it too). Joining runs Studio's own
join decision and checkout cores. A member sees "You're a member" and Open
community. Shared links get the community's own preview (`api/community-page.js`).
Members always go to Polynet's app
(`/c/:slug/home`): since Nov 13 custom sites are being removed, and
`communityMemberExperience` answers "app" for every community. It waits until
membership is known. A community with no site yet shows a short note.

The switch (Nov 6, owner only) is no longer shown in Studio. The cached
production app and an owner's approved AI request can still set it; the stored
choice (`storedCommunityMemberExperience`) is kept only for the switch's own
bookkeeping until sites are deleted, and sends no one anywhere. Before Nov 13
every link followed it: emails and DM links (`communitySitePageUrl` and
`communityPrivatePageUrl` give a site link only in site mode), and the site's
edge, which in app mode sends member pages (`/chat`, `/events`, `/learn`,
`/knowledge`, `/ask`, `/people`, and the twin's `/messages`, `/settings`,
`/communities`) to the same place in the app (`appPageFor`). The public page,
`/join`, checkout, Discover and moderation never move. Each side marks the visit
it sends (`pn_from=site` from the edge, `pn_from=app` from Studio) and never
sends a marked visit back, so in the minute after a switch, while one side may
still have the old choice cached, a member is moved at most once: no loops.

Studio no longer hands members to a site (Nov 13): the member-to-site
hand-off was removed with the switch's effect, so every member screen opens in
the app.

The retired draft-preview URL `/c/:slug/preview` resolves to `/c/:slug`. The
retired editor URLs `/c/:slug/funnel` and `/c/:slug/settings/funnel` redirect to
the community's settings.

### Users

- `/u/:handle`

This is the future public user profile route.

### Apps

- `/app/:slug`

This is the future public app profile route.

## Why Namespaces Exist

Bare slugs like `/:slug` are only acceptable if the platform guarantees one global namespace across:

- communities
- users
- apps
- reserved platform pages

That is possible, but it creates avoidable collision and migration risk.

So the contract direction is:

- keep `/c/:slug`
- use `/u/:handle`
- use `/app/:slug`

### Names changed on Nov 17

Home is `/c/:slug/home` (it was `/c/:slug/agent`); the community's list, the
phone's middle tab, is `/c/:slug/browse` (it was `/c/:slug/home`); Knowledge is
`/c/:slug/knowledge` (it was `/c/:slug/resources`). The old words still open
the same pages and are rewritten. A bookmarked phone `/home` now opens Home
rather than the list. Inside the app the tabs keep their names (`agent`,
`resources`).

### Details inside a page

Since Nov 17 2026 (#594), where you are inside a community page is part of its
path: the open thread, the lesson, and a view of Knowledge. One parser and one
builder own the format (`shared/webAppRouteState.ts`); pages read and write it
through `shared/routeDetails.ts`.

- Ids in a path are plain ids (`[A-Za-z0-9_-]`, at most 80); anything else is
  not a place and is dropped.
- A detail belongs to one page: a thread to a channel or a pod's room, a lesson
  to a course, a view to the Knowledge shelf, the open conversation to Home. It
  is dropped when the page changes, so Home is at rest each time you come back.
- History: opening a course from the Knowledge shelf, a thread, a lesson you
  chose, a view, Home's conversation, a member record, join requests, an event
  detail, or Pod Settings (`?settings=<tab>`) adds a history step so the back
  button closes it. A lesson picked for you (the next unfinished one) only
  fills in the address, without a step. Closing an in-page detail or Pod
  Settings pops the exact step pushed from its parent (`history.back()`) when
  opened in-session, or replaces in place when direct-linked/multi-hop or
  mirrored into a controller ref (`thread`, `conversation`) — never pushing a
  duplicate parent URL that would re-open what you just closed on browser Back.
  Returning from an open course to the Knowledge shelf replaces in place.
- Unified Settings navigation: Personal Settings (`/settings/*`) and Community
  Settings (`/c/:slug/settings/*`) act as one unified Settings surface.
  Entering Settings from outside pushes one return snapshot; switching between
  Personal and Community Settings panes replaces in place (except drilling from
  the phone Settings index into a detail pane), and clicking Back skips any
  Settings snapshots so one click returns directly to the page you came from.
- Compatibility: the earlier `?thread=`, `?lesson=` and `?view=` tags still open
  the same place and are rewritten to the path once.
- Members and Inbox are pages of the community (design v1, Nov 17):
  - `/c/:slug/members`, `/c/:slug/members/:membershipId` (a member's record),
    `/c/:slug/members/requests` (people waiting to join);
  - `/c/:slug/inbox`, `/c/:slug/inbox/:conversationId`. Inbox spans every
    community; the one in the address is the one whose left column shows.
  - Opening a record, the join requests, or a conversation on layered phone /
    narrow views (`<= 1023px`) is a history step so swipe-back and browser Back
    return to the list (and close the open conversation panel). On wide
    desktop, the first conversation Inbox auto-opens for you fills in the
    address with replace; switching to another conversation pushes a step.
    Inbox's own close button returns to the page it was opened from (or, when
    it was reached by Back, a link or a refresh, the community's front page).
    Inner Inbox sub-views ("Find someone", peer profile, conversation menu,
    PDF modal) consume Escape before top-level Inbox dismiss.
  - Inbox is open exactly while the address is Inbox's; nothing else keeps an
    open/closed flag. A page that opens over Inbox closes it by its own address.
  - The earlier `?open=members` and `?open=inbox` links open these pages. The
    classic layout keeps its panel and overlay.
- Phone top-bar back precedence: inner overlays (Guide Memory notes, Community
  Brain node cards, pod member rosters, chat member profiles, event details)
  register on a LIFO stack (`registerMobilePageBack`) that runs ahead of
  pod-room exit (`/pods`) and community-menu fallback (`/browse`). Phone public
  community landing pages (`/c/:slug`) suppress the desktop back header.

## Internal Operating Routes

Public object pages and internal operating views should not be the same route with hidden app state.

For communities, the public join page and the internal community operating surface are distinct.

Preferred direction:

- `/c/:slug` = hand-off to the community's own site
- `/c/:slug/chat`
- `/c/:slug/knowledge`
- `/c/:slug/events`
- `/c/:slug/settings`
- `/c/:slug/home`
- `/c/:slug/analytics`

This keeps object identity stable while making the active view explicit.
Every internal community route requires both authentication and current
community access. The browser holds while access is verified and fails closed
to the public join page.

## Legacy Workspace Compatibility

`/workspace`, `/workspace/:communitySlug`, `/workspace/community/:slug`, and
`/workspace/thread/:threadId` are no longer product destinations. They remain
recognized only as migration inputs while the protected runtime substrate is
isolated for later reuse.

Legacy entry is auth-aware:

- authenticated entry resolves through the server-authoritative member
  destination action and opens an authorized community or Discover;
- signed-out community entry opens `/c/:slug`;
- signed-out generic or thread entry opens `/`;
- old community launch setup URLs restore under `/c/:slug/settings/community`.

New code must not generate a `/workspace*` URL. The browser exposes no Workspace
page type, route builder, or navigation controller. Inbound classification is
the sole retained browser compatibility seam.

Transactional emails, digests, and reminders follow the same rule. If a
community-specific URL cannot be constructed, they fall back to `/discover`,
never to a legacy Workspace route.

## Transactional Routes

Studio has none left: `/claim` went with purchase claims and `/checkout/success`
with Studio's own checkout (Nov 6); paying happens on a community's site, whose
`/join` handles the return from Stripe. `/terms` and `/privacy` are plain public
pages, mounted without the app.

## Rules

1. `pathname` should own page identity.
2. `hash` should not own major page/view navigation.
3. The public join page and internal operating views should not share one route with hidden app-state differences.
4. Entity namespaces should remain explicit.
5. Do not add new public entity classes without defining their namespace first.
6. Standard and `/m` shell variants must share the same access decision.
7. Automatic redirects replace browser history rather than adding entries.
8. A page someone chooses (the left column, Home's shortcuts, the palette, a
   channel, a phone tab, Inbox) is a history step: it goes to the page's
   address and the screen follows the address, so Back returns to where they
   were. Choosing the page they are on, exactly as it is, adds nothing
   (`communityPageStep` in `apps/web/src/controllers/useWebCommunityRouteController.ts`).
   Corrections (a page they can't open, a community's real address) replace.

## Phone Shell Variant (`/m`)

`/m/<path>` is the phone layout of the same route: the same page identity
and the same access decision (rule 6), drawn for a phone.

- Who gets it: the installed home-screen app (its launch URL), and any phone,
  meaning a narrow screen worked by touch, `(max-width: 720px) and (pointer: coarse)`
  (`isPhoneViewport()` in `shared/browserRuntimeMode.ts`).
- A phone that opens an ordinary link starts in the phone layout and its
  address becomes `/m/<path>` by a history replace (rule 7), so back, forward
  and reload stay in it (`resolveInitialAppShellVariant` and the navigation
  controller's location handling in `apps/web/src/controllers`).
- A narrow desktop window keeps the standard layout.
- The phone's bottom tab is read from the address (design v1): `/home` selects
  Home, `/inbox` selects Inbox, any other address the community tab
  (`phoneTabForRoute` in `apps/web/src/components/webShellChromeShared.ts`).
  A tab tap goes to the tab's address; nothing stores the selected tab.
- Links Polynet hands out (invites, the community page `/c/<slug>`) stay
  without `/m`; the phone adds it on arrival.

## Transitional Note

Old hash-based deep links are no longer part of the supported route contract.

New work should use pathname routes only, and controllers should not assume hash-owned page identity.

## Best Next Steps

1. Treat this document as the canonical routing direction.
2. Keep new public entities aligned with namespace-based routing.
3. When implementing public user profiles or app profiles, use:
   - `/u/:handle`
   - `/app/:slug`
4. Continue deleting first-party Workspace references only after their runtime,
   billing, and MCP responsibilities have explicit community-scoped owners.
