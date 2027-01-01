# Polynet core contract

**Polynet owns the canonical community world and the rules for acting within
it. Founders compose their own experiences on top (their sites, their agent's
programs) without rebuilding or overriding those guarantees.**

Status: active, October 27, 2026. Replaces `invariant-core.md` and
`irreducible-core-contract.md`. Code shows what happens today; this contract
says what must happen. A disagreement is a bug to triage, not a reason to weaken
the contract. Where each part lives: [system-map.md](system-map.md).

## Three layers

| Layer | What belongs there | Changes how |
| --- | --- | --- |
| **Invariant core** | Object identity, relationships, authority, privacy, valid state transitions, evidence lineage, retry guarantees | Rarely, by contract change |
| **Configurable product rules** | Pricing and fees, admission policies, the agent's programs, available capabilities, deployment choices | Versioned policy |
| **Founder experience** | Their site's screens, navigation, branding and copy; their agent's journey and rhythm in plain words | Freely, by founders |

Hosting, the SDK, the CLI and the MCP make the core easier to consume. They sit
on this boundary and never move it.

## Core objects

| Object | Belongs to | Canonical tables |
| --- | --- | --- |
| User | none; one identity everywhere | `users`, `userProfileDetails` |
| Community | its owner | `communities` |
| Membership | community + user, unique pair | `communityMemberships` |
| Channel | community | `communityChannels`, `communityChannelParticipants` |
| Contribution | channel | `communityInteractionRoots` → `…Replies` (+ attachments, mentions, reactions) |
| Direct message | its participants | `dmConversations`, `dmParticipants`, `dmMessages` |
| Content | community | `communityResourceModules` → `communityResources` |
| Event | community | `communityEvents` |
| Money | community (founder plan) / membership (paid access) | `founderSubscriptions`, `communityPricePoints` → `communitySubscriptions` |
| Living memory | community | `communityNotes`, `communityNoteRemovals`, `communityHandbook` |
| Agent conversation | member + community | `threads`, `cloudMessages`, `runtimeRuns` |

## Invariants

1. **Explicit, validated authority scope.** Every operation declares its scope
   (a community, a conversation's participants, the user's own account,
   Discover, or operator) and is authorized for it. Community operations pass
   the community guard chain: active → funded → not blocked → entitled → role.
2. **Authority is current.** It is re-derived from stored state on every
   request. Tokens and sessions identify an actor; they never grant authority.
3. **Same domain owners, same semantics.** Studio, sites, the SDK, the CLI, the
   MCP and the agent may use different adapters, but every one reaches the same
   domain owner with the same authorization and effects. No second source of
   truth.
4. **Fail closed.** Missing, malformed or ambiguous state denies.
5. **Provider-verified money.** Verified Stripe notices and direct checks
   establish payment state. Redirects grant nothing. Refunds and disputes
   must match the charge to its subscription on the charging account.
   Only settled refunds count toward a fee reversal or loss of paid access.
   A payment hold can block paid access while a subscription still renews.
   The payer can stop that renewal without regaining access. For a confirmed
   full refund of a granted membership, the current owner on the original
   connected account can also request a stop for that exact subscription.
   Only Stripe confirms the stop. A refund alone leaves renewal unchanged
   for a granted community membership. A full refund before a guest claims
   the purchase automatically stops that ungranted subscription.
6. **Archive wins** over payment, role and membership. Restore is
   generation-fenced.
7. **Private stays private.** DMs, a member's private conversation with the
   agent and private answers never become shared memory and never cross
   communities. Founders see outcomes, not members' private words.
8. **Memory is cited.** No accepted knowledge without an immutable source
   citation. Editing or deleting the source changes what can be reused.
9. **Durable effects are idempotent** and leave a receipt: admission, posts,
   approvals, payments, deploys, memory outcomes, agent messages.
10. **An actor never exceeds its grant.** A member's site acts as that member,
    inside that community, in the member lane. Founder administration from a
    site needs separately authorized management operations, never an ordinary
    member session. Through the MCP each person's own AI gets the lens of their
    role: member, moderator or builder.
11. **One agent per community.** Agent-page conversations, @mention replies,
    site conversations and proactive work are the same community agent. What
    it writes for a member is the agent's post, attributed to that member.
    Member, builder and autonomous permissions remain separate.
12. **Rules live in code.** Anything that sends, publishes, spends or changes
    durable facts is checked by deterministic code at the moment it happens,
    never only by a prompt.

## Canonical surfaces (must keep)

These must not be deleted in reduction passes. Changing one means updating this
document in the same PR.

1. One authenticated product capability set, with operator authority kept
   separate from customer pricing.
2. Canonical community interaction substrate + canonical community UX.
3. The community agent harness under explicit, server-validated community
   context.
4. Community knowledge: resources, founder handbook, and living community notes (`memory/`).
5. Official Polynet MCP and the canonical semantic operation seam.
6. Voice UX: web voice capture and the `voice_transcribe` endpoint.
7. Community money rails: founder funding, paid-member checkout, Stripe Connect
   Express onboarding, the webhook chain and payouts.

### Studio community surface

- Channel-based Chat.
- Resources.
- Events.
- Member context in Studio uses the same authorized roster and member tools
  everywhere: on desktop the member list is shown as a page inside the
  community frame with the opened profile in the right rail, and on mobile it
  uses the compact right-rail/member panel list. See
  docs/specs/design-system-v1-implementation-plan.md.
- The member's private conversation under the selected community context uses
  the desktop Agent page and mobile Agent root. The floating launcher is retired;
  `member_agent_dock` component and receipt names remain compatibility vocabulary.
- Builder-only Settings and Analytics.

Core agent paths: member conversations run under explicit, server-validated
community context, and member interactions and autonomous community-agent authority remain separate.

### Connected app authority

- A renewable desktop sign-in requires explicit browser consent, S256 PKCE,
  the registered loopback callback and exactly `member:read`, or both member
  scopes for a posting approval. A code for a
  short sign-in cannot be upgraded. Recheck the original account, app, seat,
  community and current permissions for renewal and for each content request.
- Rotate the bearer and renewal credential together. Store hashes only and
  keep the original consent deadline. Reuse of a spent renewal or a member
  stopping their own sign-in ends both credentials for that sign-in. Ending
  access prevents further reads. It cannot erase an existing offline copy.
- **Read sync on the Mac is the member's own choice.** Consent asks for it
  apart from reading and posting, and unchecking it still signs in. The
  approval (`desktopReadSyncId`) moves only that member's read position,
  forward only, in a channel they can read now, and names both the approval
  and the channel each time, retries included. It adds no scope. An older or
  unchecked approval never gains it at exchange or renewal.
- The registered Mac sign-in may see which unseen posts tagged its member, as
  ids, times and flags for channels it can already read. Hidden, removed and
  moved posts are left out, and an owner gets no wider view.
- **The member directory on the Mac is disclosed at consent.** Only a Mac
  sign-in approved with it (`desktopMembers`) reads Members and profiles, with
  Studio's member-facing rules and app-specific IDs. Earlier approvals never
  gain it and no other connected app can ask for it.
- **Files, reactions and edits on the Mac are disclosed at consent.** Only a
  Mac sign-in approved with it (`desktopMedia`) opens files on posts, and only
  with posting does it add files, react, or edit the member's own words.
  Earlier approvals never gain it and no other connected app can ask for it.
  Each file request checks the member, room and message again, and answers with
  bytes, never an address. A file uploaded on the Mac is unsent until one
  message claims it, from the same approval, room and thread. An edit names the
  version it replaces, keeps the files, and adds no mention.
- **Each person controls their Mac Inbox.** PolyNet for Mac reads
  and answers direct messages only under that person's own approval for that
  Mac (`macInboxGrants`). Community credentials, connected apps and managers
  cannot obtain, see, use or end it, and it grants no community access. It
  always asks, and sends under Studio's own relationship, block and rate rules,
  checked again at each send. Words approved under one approval are never sent
  under another. It starts a conversation only if that approval disclosed it
  (`canStart`), only with a first message the person sends, and only to someone
  named by their own standing directory sign-in and still listed there.
- Managed characters share the community Guide's funding and member permissions.
  The app, member, community and character identify a private conversation.
  Archiving a character blocks approval posts and tool access. Usage already
  incurred can still settle. An accepted request can replay its receipt without
  starting new work.
- An external sale requires a current app credential and an active community
  within the grant transaction. Older timestamped reports cannot undo newer
  ones. Cancellation follows the original buyer. A new purchase requires
  verified ownership of the reported email before it grants access.

## Current product rules (configurable, not invariant)

- Public connected apps get at most four hours per bearer. A member can
  explicitly allow desktop renewals for up to 30 days. Confidential
  app sessions retain their eight-hour limit.
- Each connected app can run one queued or running Guide turn per member and
  community. An unanswered approval holds only its own thread.
- Builders can save up to 12 active characters and 48 total per community.
  The immediate MCP save requires an explicit slug to update or archive.
- Three founder tiers, no free trial (per community, see [specs/agent-pricing-and-overage-v1.md](specs/agent-pricing-and-overage-v1.md)):
  - **Free ($0/month):** unlimited members, up to 10 unfunded live communities per owner, zero-AI weekly digests, official Polynet MCP, no hosted AI.
  - **Guide ($20/month per community):** reactive 1:1 chats, `@mentions`, active-thread follow-ups, and living memory ($3/month included AI allowance).
  - **Chief of Staff ($100/month per community):** everything in Guide plus Daily Briefs, proactive Member & Builder Check-Ins, unanswered-question auto-replies, and optional prepaid `$30 → +$20 AI` usage boosts within a founder-set monthly safety cap ($20/month included AI allowance). Legacy `$79` subscriptions are grandfathered as Chief of Staff.
- A 2.9% application fee on paid-member revenue across all tiers, versioned in commerce policy.
- Entry policies: open, approval, paid.
- Proactive agent: founders see outcomes, at most two agent-started messages
  per member per week, outreach in draft mode until the founder widens it
  ([spec](specs/proactive-community-agent-v0.md)).

## Retirement candidates: dependency and data proof required

None of these is deletion-ready until its writers, compatibility obligations
and data are proven gone, following the two-release pattern in
[alpha-release-workflow.md](alpha-release-workflow.md).

| Candidate | Known state |
| --- | --- |
| Retired site/crawl/legacy tables (`communityDomains`, `communitySiteDeploys`, `communityAppSessions`, `communityAppHandoffs`, `communityOwnerApprovals`, `communityPublicPages`, `communityLessonMentions`, `platformOperatorSummary`, `memberWriteRateCounters`, `userEntitlements`, `communitySourceCrawlJobs`, `communitySourceUnits`, `communitySourceUnitContents`, `memberProfileSpines`) | Awaiting two-release data census and Neil's sign-off before drop |
| `communityOnboardingSessions` | No writers found |
| Legacy chat, funnels, integrations, skills, personal-agent, own-account provider, credit, and AI feed tables | Emptied and dropped Nov 7, 2026 (local backups kept) |

## Open risks

- **Unbounded history:** diagnostics and run events grow without retention.
- **Hot spots:** `communityResources.ts`, `threads.ts`, `apps/web/src/App.tsx`.
  Add stable operation boundaries before exposing them.

## Deletion boundary

Safe deletions are dead code and duplicate or legacy paths outside this
contract. Any change to a listed surface must update this document and keep
`npm run check:invariants` and `npm run test:unit` passing.
