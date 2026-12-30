# Pods (v0 spec)

Status: direction agreed 2026-11-12. Slices 1–3 are built on staging (see
"Slices"); members' own agents in a pod (slice 4) and the agents' table are
not. Pods replace private channels as a concept. How the guide and memory
work inside a pod is owned by `agent-system-end-state.md`.

## What a pod is

A pod is a small group inside a community with **a purpose, a host and a
rhythm**, sold as a higher-touch tier: base access to the community at one
price, access to a pod for more per month. Members in a pod get more
one-on-one time with the hosts, a private room, private knowledge, and can
plug their own AI agents in to work together.

A pod has:

- **A name and purpose** ("Founders pod", "Launch in 30 days").
- **Hosts**: the builder, or people the builder assigns.
- **Seats**: a limit the builder sets (optional).
- **A price**: per month, on top of base membership (optional; a pod can be
  free or invite-only).
- **A rhythm**: usually a recurring pod call.
- **A room**: its own conversation.
- **Its own knowledge**, private to the pod.
- **Agents**: its members' own agents and, with the Agent plan, the
  community's guide.

**The builder decides how each pod works.** The default is open-ended and
monthly recurring. A member can be in several pods.

## Why not private channels

A list of private channels down the left column says nothing about what each
one is for, who it's for or what it costs, and it grows without limit. Pods
are one item in the left column, **Pods**, which opens the Pods page (as
Knowledge does). When a person belongs to one or more pods (an active grant or
host seat), a collapsible Linear-style branch under **Pods** offers direct
shortcuts to at most **3** of their pods (hidden when in zero pods or in Member
View); anything beyond 3 is reached from the Pods page, and rooms a person is
not in are never listed in the left column.

## Who sees what

### The Pods page

| Viewer | Sees |
|---|---|
| **Builder and hosts** | Every pod as a card: members, seats filled, monthly revenue, next call, how active it has been. "New pod". |
| **A member in pods** | Their pods first; opening one goes inside. Then listed pods they could join. |
| **A member in no pod** | Listed pods from the outside only. |
| **A visitor** | Nothing. |

### Listed and hidden (the builder chooses per pod)

- **Listed** (default): members who aren't in it see its card from outside:
  name, what you get, hosts, price, seats left, and "Join" or "Ask to join".
  Never who is inside, what is said, or its knowledge.
- **Hidden**: only its members, its hosts and the builder know it exists.
  Join and plan-change previews omit hidden pod names. Multiple plans can
  include the same pod. Each plan keeps its own grants. A connected app
  reports one current qualifying tier per verified email, even when plans
  share a pod. A plan change retains the seat while any held plan includes
  it. Independent host and paid seats keep their own access rules.

### A pod's own page

One address per pod, `/c/:slug/pods/:pod`, for hosts to share anywhere. Who
opens it decides what it shows (Nov 17, design v1): anyone who can enter (in
the pod, its hosts, the builder) sees its landing page, with "Open the pod" as
the way into its room; a member who can't sees its outside page (listed pods
only); anyone else gets "not found", so a hidden pod never shows. The page
never redirects after loading. The builder and hosts preview the outside page
from the pod's right column ("See its page").

The address is what is shown: picking a pod on the Pods page is a history
step to its address. The pod someone was last in is remembered (per community,
in their browser) and shown first when they open Pods on a wide screen; on a
narrow screen Pods is the list. The room's "← Pods" arrow goes to that pod on
the Pods page. Leaving a pod forgets it. The room itself keeps its channel
address. The outside page has fixed sections,
filled from the pod and hidden when empty: name and purpose, **What you get**
(up to four short lines), hosts, price and seats, and one button (Join, Ask to
join, Join the waitlist, Full, or what the viewer already did). No page builder.

### Your membership

In the pod's right column: "You're in" (added by a host), "+$100/month · renews
Dec 12", "Leaving · access until Dec 12", or "Your last payment didn't go
through" (with the same email communities send). **Leave pod**: paying members
stop renewing and keep access to the end of the period; anyone else is out at
once. The builder and hosts see how each member is in: Paying, Leaving, Payment
problem, or Added by a host.

### Inside a pod

- **Middle**: the pod's conversation (the channel experience).
- **Right column**: who is in it (people and agents), the next pod call, each
  member's goal and progress, the pod's knowledge, and (with the Agent plan)
  the guide's catch-up for the pod.

### What tells you something happened (Neil, Nov 18)

A pod behaves exactly like a channel for these signals; the only difference
is who is in it. There is no separate pod notification system.

| What happened | Dot | Email |
|---|---|---|
| Someone posted in a pod you are in | a quiet dot on **Pods** and on that pod's card | no |
| Someone tagged you in a pod | the accent dot (the tag wins over the quiet one) | yes, the same tag email as in a channel, with the same preferences and limits |
| Activity in a pod you are not in | nothing | nothing |

"In the pod" is the Pods page's own rule (`isInPod` in
`convex/communityPods.ts`): an active grant or one of its hosts. Builders and
admins can open every pod but get its quiet dot only for the pods they are in;
a tag reaches whoever was tagged, anywhere they can read. Your own messages
never light your own dot (this holds for every channel). Opening the pod's room
clears its dots the way a channel's clear (the same read position). The dots
are `convex/communityAttention.ts` combined by `shared/podsAttentionDot.ts`.
`@everybody` in a pod reaches the people who can read it: its members, the
builder and admins. A tag you haven't seen is also a line at the top of Home,
in a pod or a channel, for every role (see "Home" in
`docs/specs/agent-access-v0.md`); opening the room clears the line and the dot
together.

## Pod knowledge

Two layers with a one-way wall:

- A pod **reads** the community's knowledge **and** its own.
- What is learned **inside** a pod stays in the pod: notes saved from its
  conversation, its calls and its agents' work never appear in the
  community's Knowledge, in the guide's answers outside the pod, in Home's
  moments, or in any summary a non-member can read.
- Readers of pod knowledge: its members, its hosts, the agents plugged into
  it, and the guide while it is working inside that pod.
- The only way out: a host **publishes** a pod note to the community, on
  purpose. Nothing leaves automatically.

## Money and access

Decided with Neil 2026-11-12, replacing "one plan that includes base
membership". The irreducible parts:

1. **A price**: one monthly number on the pod, charged **on top of** whatever
   the member pays for the community ("+$100/month on top of your
   membership"). The builder picks the number; Polynet never computes a
   difference, so members on different base prices are all correct.
2. **A subscription**: the member's payment for that pod, separate from their
   membership payment, on the builder's Stripe account with Polynet's 2.9%.
3. **A grant**: the pod room's existing access row
   (`communityChannelParticipants`). Payment writes and removes it, as a host
   does by hand. The access rule is unchanged: in the community, and on the
   pod's list.

Events:

- **Join**: Join → Stripe → Stripe's verified notice adds the row. The return
  page grants nothing.
- **Renewal**: nothing changes.
- **Leave the pod**: stops renewing; access lasts to the end of the period.
- **Failed payment**: Stripe retries; access stays until Stripe ends the
  subscription.
- **Refund or dispute**: that pod only loses access, and its subscription
  stops. A won dispute doesn't reopen it; the member can join again.
- **Can't reach the pod any more** (left or removed from the community,
  taken off the pod by a host, the pod closed, or the community archived):
  access and billing stop at once (an hourly pass is the safety net),
  refunding in full only a payment that never let them in.
- **Price change**: a new price for new joins; existing members keep theirs.

Each pod picks one gate: invite only (hosts add people), ask to join (a host
approves), or paid. A member can be in any number of paid pods. Seats are
checked when checkout starts; a full paid pod shows "Full" and hosts add
people by hand.

**Plans include pods** (decided with Neil 2026-11-13): a plan (Manage →
Plans) can include pods, so a plan is a price, grants and pods. For
Distribution Engineer: Connect $47 and Setter $197 are the community without a
pod; CRIS $297, the drop-in agency, includes its pod. Whoever holds the plan,
sold through Polynet's checkout or the community's own app, has a seat in each
pod it includes; moving to a plan without it, lapsing or leaving takes the seat
away (`convex/communityPlanPods.ts`, called wherever access changes). A seat
records why it is open (`communityChannelParticipants.reasons`: host, paid,
plan) and stays open while any reason holds, so a plan never removes a host's
add or a pod payment, and a pod payment ending never removes a plan's seat. A
plan's seat ignores the pod's seat limit, and neither a host nor the member can
take it away on its own: it follows the plan. A pod priced on its own (above)
stays for communities that sell a pod by itself.

**A pod's pitch is in the right column** (Nov 13): the Pods page lists pods;
picking one you're not in shows its pitch in the right column (on a narrow
screen, the page itself): what it is, what you get, its hosts, and how you get
in. A pod a plan includes says "Included with CRIS" and offers "Switch to CRIS"
to a member who pays Polynet monthly (the plan change below); otherwise its own
price, or asking. Its address (/c/:slug/pods/:pod) opens the Pods page with it
picked; there is no separate pod page. Builders and hosts see it as members do
from the pod's own right column.

**Changing plan** (Nov 13, `convex/communityPlanChange.ts`): a member who pays
Polynet monthly moves to another plan on sale from their community settings
("Your plan"). Their Stripe subscription moves to the new plan's price: up is
charged the difference now and only moves once paid; down moves now with the
rest of the month credited. Stripe's notice records it (the price Stripe bills
is the member's), and the plan's pods and grants follow. A plan bought in the
community's own app is changed there.

Not built: plan switching, proration, combined prices, approve-then-pay, seat
holds during checkout, a paid waitlist, a combined community-plus-pod
checkout.

Code shape: the price lives on the pod record; `communityPodPayments` holds
each pod checkout and, once Stripe confirms it, its subscription, apart from
`checkoutSessions` and `communitySubscriptions` (whose code assumes one per
membership); one branch in the Stripe notice handler routes anything carrying
`pod_payment_id` to the pod path. Live community billing is untouched.

## Agents in pods

- **Bring your own agent.** A member connects their own AI agent to a pod
  through the Polynet MCP. It appears in the pod as "Maya's agent", always
  labelled as an agent and as whose it is.
- **It acts for its member only**, and **speaks only when told to**: by its
  owner, or when someone in the pod asks it directly.
- **It sees that pod only**: the pod's conversation and knowledge, and the
  community's shared knowledge. Never other pods, DMs, or other members'
  sessions.
- **The member pays for their own agent** (it is their AI); it costs the
  builder nothing.
- **The community's guide** is in a pod only when the builder has the Agent
  plan and has added it to that pod. There it facilitates: gathers updates,
  notices who is stuck, drafts the call agenda, writes the pod's catch-up.
  What it learns there stays pod knowledge.
- **Hosts stay in control**: they can mute or remove any agent, and see which
  agents are connected.
- **Later, not in v0: the agents' table.** A place in a pod where every
  member's agent works one shared problem together (each brings its member's
  context; the result comes back to the pod). The design leaves room for it:
  agents are first-class pod participants with their own identity, scope and
  rate limits.

## How it sits on what exists

- **The room** is today's invite-only channel (`communityChannels` with
  restricted access, grants in `communityChannelParticipants`); its access
  checks, privacy rules and the "agent sees only rooms it was added to" rule
  carry over (`community-private-channels-v1.md`).
- **New**: a pod record (purpose, hosts, seats, listed or hidden, price point,
  rhythm) pointing at its room; pod-scoped notes; pod calls (events visible to
  the pod only); agent participants.
- **Default visibility (listed unless explicitly hidden)**: restricted rooms
  without an explicit `hidden` setting default to **listed** pods with no price
  (visible from outside with name, purpose, hosts and join/request actions;
  messages, members, notes and call links stay strictly locked inside). Builders
  who want a secret invite-only pod explicitly choose **Hidden**. Creating a
  "private channel" is replaced by "New pod".
- **Lessons from the earlier outside attempt** (PR #290): the community agent
  must not read pod calls or pod content unless it is in that pod; changing a
  pod's audience must never fire automations for everyone; "who is in this
  pod" has one reader that goes through the access lens.

## Slices (each ships to staging, then Neil's acceptance)

1. **The Pods page and pods as groups.** The pod record, "Pods" in the left
   column, the builder's view of all pods, a member's pods, inside a pod (room
   + who's in it). Hosts add people by hand. Private channels become hidden
   pods and leave the left column.
2. **Listed pods and paid access.** 2a (built): listed or hidden, the outside
   view, ask to join, seats and waitlist, hosts. 2b (built): a pod price and
   Join through Stripe. 2c (built): refunds, disputes and the sweep that
   stops billing for pods someone can't reach.
3. **Pod calls (3a, built) and pod knowledge (3b).** 3a: a pod call is an
   event with a pod (`communityEvents.podChannelId`), reusing recurrence,
   and reminders ("I'm going" came off the page on Nov 14: not needed yet).
   One rule (`convex/communityEventAudience.ts`):
   only people who can enter the pod see it, in every reader (Events, Home,
   the guide and MCP, reminders; never the handbook, the founder's brief or
   anything public). Hosts schedule and cancel their pod's calls from its
   right column. The outside page shows the rhythm only, never the link.
   Owners and admins can also schedule a private call with the exact pod slug
   from `builder/pods.json` in `polynet_create_event`. An unknown or inactive
   pod stops the request. Omitting the pod creates a community event.
   The audience stays fixed. Edit or cancel pod calls in the pod.
   Pod rooms created through the tool default to recording off and host-only
   access to saved material. Turning recording off for a pod also disables
   automatic voice transcription. Room text chat can still be saved.
   Private reminder jobs keep a reference to the occurrence. Each claim
   and delivery rechecks the current seat, membership, plan, preferences
   and live date before revealing any call details.
   Original scope:
   **Pod knowledge and pod calls.**
   3b slice 1 (built): pod notes in the pod's right column. The pod reads,
   its hosts and the builders write, and a builder can publish a note to the
   community's Knowledge as a copy marked "Shared from the X pod". The wall is
   built in, as a scope (Nov 15, replacing the first build's separate
   `communityPodNotes` table): every memory row carries a scope key
   (`community:<id>` or `pod:<roomId>`) and every read names one scope,
   through one door (`convex/communityNotesStore.ts`), so no reader of
   community notes, search, Home, the handbook or the agent's file system
   can show a pod's notes; a test (`scripts/memory_scope_wall.test.ts`) keeps
   every other module away from the tables. Members read but don't write
   yet (a member's text in shared memory is the injection path closed Nov 5).
   The guide working inside a pod reads that pod (its facts, room and
   memory, `convex/communityPodFacts.ts`) and no other, and a nightly review
   per pod keeps the pod's memory. "Save from a message" moves to the
   provenance slice. Research and reasoning: markdown notes with
   provenance, supersession and an index, on the file system agents already
   read; no graph database. Pod-scoped notes with the one-way wall and
   "publish to community"; pod-only events; with the Agent plan, the guide in
   a pod and its catch-up (uses the gateway's summaries).
4. **Members' own agents.** Connect an agent to a pod, labelled, pod-scoped,
   speaks when told to, host controls.
5. **Later: the agents' table** (agent-to-agent work on one shared problem).

## Open questions

1. Seats: a default limit (say 12), or none unless the builder sets one?
2. "Ask to join" for listed pods with no price: does the host approve each
   person, or is joining instant?
3. Cohorts with an end date (the builder's choice per pod): in v0, or after
   open-ended pods prove themselves?
4. Should a pod's hosts be able to see its revenue, or only the builder?

## Not in v0

Pods on community sites, pod-level
automations, and the agents' table.

## The outside page sells the pod (Nov 24)

- **Cover and About.** A builder adds a cover image (uploaded like a course
  cover, with its focus point) and an About of a few short paragraphs (up to
  1,500 characters) in the pod's right column. The outside page shows the
  cover over the name and the About under "What you get"; the Pods page's
  cards for pods you can join show the cover.
- **What this pod knows, as a shape.** A member outside a listed pod sees the
  pod's map as a small drawing with no words (`communityBrain:getPodBrainShape`,
  `brainShapeOf`): dots, how they cluster and what is used together. No note's
  name or text, no subject's name, nothing about who said what. A hidden pod,
  or someone outside the community, gets nothing; the full pod map still needs
  a seat in the pod.

## Pod settings (Nov 24)

One window over the pod, opened from its right column ("Pod settings" under
About this pod, "Manage" on the people part, or `?settings=<tab>` in the
address, so Back closes it). The right column itself only shows the pod.

- **Pitch** (the pod's hosts and the builder): what it's for, what you get,
  About and cover, with the page members outside the pod see beside it.
- **People** (hosts and the builder): join requests (Add, Decline), everyone in
  the pod and how they're in (paying, added, leaving, payment problem, from
  their plan), and adding a community member directly (`addPodMember`). The
  builder also turns hosts on and off and takes people off (their pod billing
  stops); a seat their plan gives can't be taken away here.
- **Access** (the builder): listed or hidden, seats, price, and the plans that
  include the pod.
- **Pod** (the builder): rename, the link, delete. A pod people still pay for
  can't be deleted (`community_pod_has_payments`): take them off first.

Later, community settings gets a Pods section that opens this same window.

