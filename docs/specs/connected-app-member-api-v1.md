# Phase 1 technical specification — PolyNet Connected App Member API

**Status:** Approved Phase 1 specification with v1 simplicity trims applied (Dec 12, 2026 from `main` at `8cf0b87c2`)

> **Locked v1 simplicity trims (Neil-approved Dec 12, 2026):**
> 1. **3 OAuth scopes** (`member:read`, `member:write`, `guide:chat`) instead of 7. Slice 1A distributes `member:read`; Slice 1B enables `member:write`; Slice 1D enables `guide:chat`.
> 2. **Stateless AES-256-GCM sealed HttpOnly cookies** in `@polynet/app-sdk/worker` (zero creator-side D1/KV session DB required; PolyNet `connectedAppMemberSessions` is the single revocation source of truth).
> 3. **Direct member-post Guide approval answers** (`POST /guide/approvals/:id/answer`) restricted strictly to `member`-level `post` cards (no extra first-party confirmation redirect needed since `member:write` already permits posting).
> 4. **Keep `convex/httpAuth.ts` 100% stateless** (no local WorkOS session revocation fence in v1; delegated tokens expire in 8h and revoke immediately on app logout, app disconnect, secret rotation, leave/remove/block, or archive).

## Browser entry update · 2026-12-30

A founder’s site can use the public browser SDK without the server adapter
described below. `GET /apps/v1/public/config?community=<slug>` returns the
registered callbacks and current `admission`. `app.join({ plan, billingPeriod })`
selects an exact native offer before sign-in. `app.signIn()` remains the free,
approval and existing-member path. Both end at the registered callback where
`app.ready()` revalidates membership via `GET /apps/v1/member/me`. The
public client never handles server credentials, raw sales or buyer preflight.
See the [current guide](../product/guides/build-a-connected-member-app.md)
and [server checkout guide](../product/guides/connect-your-app.md).

## 1. Architecture decision

Build a thin, typed member API over PolyNet’s existing domain owners.

```text
Creator-hosted website
        │
        │ Secure HttpOnly session cookie
        ▼
Creator's Worker / server
        │
        │ App secret + delegated member token
        ▼
PolyNet /apps/v1/member/*
        │
        ├── Identity and current membership
        ├── Member-site permission ceiling
        ├── Rate limits and operation receipts
        │
        ├── Channels, interactions and reactions
        ├── Courses, lessons and progress
        ├── Pods and events
        └── Existing community Guide
                    │
                    ▼
            CommunityAgentDO
            Founder-funded inference
            Approval cards and receipts
```

The creator owns the experience. PolyNet owns membership, authorization, persistence, money and agent execution.

Eon City uses exactly the same SDK, OAuth registration, permissions and limits available to every creator.

### Existing capability assessment

| Capability | Existing foundation | Phase 1 work |
|---|---|---|
| App registration and secrets | Complete | Extend |
| OAuth authorization and PKCE | Complete | Add delegated consent |
| Pairwise user identity | Complete | Reuse |
| Delegated member sessions | Missing | Build |
| Member permission lens | Exists | Harden |
| Forum and reactions | Exists | Expose safely |
| Courses and progress | Exists | Expose safely |
| Pods | Exists | Add member-site join permission |
| Events and calls | Exists | Add participant-only handoff |
| Authenticated Guide | Exists | Add delegated runtime admission |
| Typed external SDK | Missing | Build |
| Eon City authentication | Missing | Build |

The most significant engineering work is delegated Guide execution and permission narrowing. The other primitives already have substantial implementations.

---

# 2. OAuth and delegated sessions

## 2.1 Existing foundation

| Source | Existing behavior |
|---|---|
| [connectedApps.ts:167](../../convex/connectedApps.ts:167) | Registers app, secret and callbacks |
| [connectedApps.ts:231](../../convex/connectedApps.ts:231) | Secret rotation |
| [connectedApps.ts:244](../../convex/connectedApps.ts:244) | App revocation |
| [connectedApps.ts:311](../../convex/connectedApps.ts:311) | Authorization context |
| [connectedApps.ts:360](../../convex/connectedApps.ts:360) | Authorization-code creation |
| [connectedApps.ts:409](../../convex/connectedApps.ts:409) | Atomic code redemption |
| [httpConnectedApps.ts:160](../../convex/httpConnectedApps.ts:160) | Server-to-server token endpoint |
| [schema.ts:1675](../../convex/schema.ts:1675) | App, code and identity tables |

Keep the existing five-minute authorization codes, S256 PKCE, verified email, account setup, exact callback registration and `pusr_` pairwise identities.

## 2.2 Authentication choice

| Design | Assessment |
|---|---|
| Member bearer token alone | A stolen token is independently usable |
| App secret plus member token | Both credentials are required, with independent revocation |
| Signed JWT carrying permissions | Adds stale-authority and revocation complexity |

**Choose app secret plus opaque member token.**

```http
Authorization: Bearer psk_<48 lowercase hex characters>
X-Polynet-Member-Token: pmem_<64 lowercase hex characters>
```

The existing app secret continues authenticating the creator’s server. The new member token identifies the consenting member within that app.

Neither credential can substitute for the other.

No browser CORS support. No credentials in query strings, browser storage, URLs or analytics.

## 2.3 Scopes

Use three explicit scopes (locked v1 simplicity trim).

| Scope | Grants |
|---|---|
| `member:read` | Identity, current access, and visible community content (channels, threads, replies, courses, lessons, progress, pods, events) |
| `member:write` | Participate as a member: create threads and replies, set reactions, acknowledge reads, update own lesson completion, request unpaid pods, and join eligible calls |
| `guide:chat` | Read and send messages in the app’s isolated Guide conversation and answer app-scoped `member` post approval cards |

Rules:

- Delegated grants require `member:read`.
- `member:write` and `guide:chat` both require `member:read`.
- Guide member-post actions also require `member:write`.
- Unknown or malformed scopes return `invalid_scope`.
- Missing scope preserves the existing identity-only OAuth behavior.
- The authorization code stores the approved scopes. Redemption cannot widen them.

Scopes are permission ceilings. Current stored access remains authoritative.

## 2.4 Exact schema

Add to [schema.ts](../../convex/schema.ts) alongside the existing connected-app tables.

```ts
const connectedAppMemberScope = v.union(
  v.literal("member:read"),
  v.literal("member:write"),
  v.literal("guide:chat"),
)

connectedAppMemberSessions: defineTable({
  appId: v.string(),
  communityId: v.id("communities"),
  userId: v.id("users"),
  pairwiseUserId: v.string(),

  tokenHash: v.string(),
  scopes: v.array(connectedAppMemberScope),

  appGeneration: v.number(),
  communityLifecycleGeneration: v.number(),
  memberGeneration: v.number(),

  membershipId: v.optional(v.id("communityMemberships")),
  membershipActivationSequence: v.optional(v.number()),
  ownerAtIssue: v.boolean(),

  redirectUri: v.string(),
  workosSessionHash: v.optional(v.string()),

  createdAt: v.number(),
  expiresAt: v.number(),

  revokedAt: v.optional(v.number()),
  revokedReason: v.optional(v.union(
    v.literal("logout"),
    v.literal("app_revoked"),
    v.literal("secret_rotated"),
    v.literal("access_ended"),
    v.literal("blocked"),
    v.literal("user_revoked"),
    v.literal("studio_logout"),
  )),
})
  .index("by_tokenHash", ["tokenHash"])
  .index("by_app_user", ["appId", "userId"])
  .index("by_community_user", ["communityId", "userId"])
  .index("by_workosSessionHash", ["workosSessionHash"])
  .index("by_expiresAt", ["expiresAt"])
```

Additional additive schema changes:

```ts
// connectedApps
memberSessionGeneration: v.optional(v.number())

// connectedAppAuthCodes
scopes: v.optional(v.array(connectedAppMemberScope))
appGeneration: v.optional(v.number())
memberGeneration: v.optional(v.number())
communityLifecycleGeneration: v.optional(v.number())
workosSessionHash: v.optional(v.string())

// communityMemberships
connectedAppGeneration: v.optional(v.number())
```

Use zero for missing generation values. For an owner without a membership row, use an optional generation field on the community owner binding, checked with the current `ownerId`.

**Important owner edge case.** [communityHeldTiers.ts:13–18](../../convex/communityHeldTiers.ts:13) requires an active membership row. The owner can have community authority without one. Delegated authorization needs a deliberate owner projection using current ownership and entitlement, with ordinary member capabilities only.

Never create a synthetic membership to make OAuth work.

## 2.5 Token lifetime and revocation

Recommended initial policy:

| Credential | Lifetime |
|---|---|
| OAuth authorization code | Existing 5 minutes |
| OAuth state and verifier | 10 minutes |
| Delegated member token | 8 hours absolute |
| Creator session cookie | At most 8 hours |
| Refresh token | None in Phase 1 |

Use 32 random bytes per member token. Persist only its SHA-256 hash.

An expired session requires the standard OAuth flow again. Existing PolyNet authentication can make this inexpensive. This avoids introducing a refresh-token family, rotation races and reuse detection before they are necessary.

`grant_type=refresh_token` continues returning `unsupported_grant_type` for
these confidential clients.

#### Desktop extension for PolyNet for Mac

In **Settings → Your app → PolyNet for Mac**, choose **Enable Mac access**.
Share the community link with existing members who have the Mac preview.
They paste it into **Connect** and approve access in their browser. Anyone
using that unlocked Mac account can read the offline copy. **Manage →
Disconnect** stops future access for this app. It cannot erase saved copies.

Mac member links to a channel, thread, Guide, lesson, event, Inbox,
conversation or account settings end with `#mac`. The web app removes the
fragment and checks its own session. If signed out, it returns through login
to the same internal destination. Public invitations, checkout and OAuth
callbacks keep their existing routes. Anyone can add the fragment. It conveys
no credentials, identity or permissions. A different browser account must
still have access in its own right.

Studio calls `connectedApps.enableDesktopAccess` with the community ID.
Convex checks current manager access and uses one of the three connected app
slots for a public client with only the callback below. It issues no member
credentials. Repeating setup preserves an existing compatible client and its
other callbacks. A conflicting registration or full list is left unchanged.
Review the existing apps under **Manage** and disconnect only an unused app.
The link comes from the community’s current admission page and grants no access.

The public client with the registered `http://127.0.0.1:47615/connected`
callback can request `access_type=offline` and `scope=member:read`.
Explicit consent chooses four hours or a fixed 30-day deadline. The shorter
choice uses the existing exchange. The longer choice adds `refresh_token`
and `refresh_expires_in` (seconds remaining) to the exchange response.

Only the official Mac registration can advertise `desktop_guide: true`. The
server marks new registrations created through **Enable Mac access**. Existing
registrations require operator verification of the community and app ID before
`connectedApps:markExistingMacInternal`. Matching the name or callback alone
never grants access.

Mac requests `desktop_guide=1`, `prompt=consent`, the exact loopback callback
and `scope=member:read guide:chat`, with no other desktop choices or offline
access. The short grant must confirm `desktop_guide: true` and the same
community and member. Ordinary and previously issued Guide grants stay
app-isolated. Earlier app conversations are never copied.

For this permission only, `GET guide/thread` reads the member’s active web
episode, returns `thread_id` (or `new` before creation) and `web_turn`
(`running`, `waiting_approval` or null). Cursors are episode-specific. Send
`expected_thread` with the text to `POST guide/turns`. A changed episode or
busy thread returns 409. Mac uses the same message rows with read-only member
tools. It cannot select arbitrary threads, post to channels, approve actions
or open characters through this grant.

Where public configuration advertises `desktop_posting: true`, a separate
browser approval with `desktop_posting=1`, `prompt=consent` and exactly
`scope=member:read member:write` permits text posts and replies only, unless
it also discloses [files, reactions and edits](#files-reactions-and-edits-on-the-mac). Neither
duration allows other member writes or Guide access. Both are revocable under
Account → Desktop sign-ins. A read-only approval can never be upgraded by
exchange or refresh. Consent and exchange must identify the same membership.

The posting exchange includes `community.slug` and a non-secret UUID
`posting_id` identifying this approval. Rotation preserves it. On a deliberate
send the Mac persists the account, app, channel ID, channel slug, parent if
any, text, original posting ID and a new operation UUID. It sends
`{text, channel_id, posting_id}` to the usual thread or reply endpoint with
that UUID as the `Idempotency-Key`. The server checks the resolved channel ID
even when the slug was reused. All fields participate in the normal receipt
fingerprint. A different sign-in can recover the current visible message
from an exact completed receipt, subject to current permission and authorship.
Without that receipt, a different approval returns 409
`posting_approval_changed`. The member must review and send again. Unsent
drafts stay on the device. Sign-out stops sends and preserves local text.

##### Mentions and read positions on the Mac

`GET /apps/v1/member/channels` adds `attention` to each channel for a sign-in
at the registered Mac callback, including existing read-only and posting
approvals. Every other client, and the embedded Guide, keeps its shape.

```json
"attention": {
  "seen_through_at_ms": 0,
  "latest_from_others_at_ms": null,
  "mentions": [{
    "id": "...", "root_id": "...", "reply_id": null,
    "created_at_ms": 1800000000000, "everybody": false, "reply": false
  }]
}
```

`seen_through_at_ms` is the member’s shared Polynet read position, 0 when
there is none. `mentions` are the unseen tags Home counts: by name, through
@everybody (`everybody`), and replies to them (`reply`). Newest first, from
the newest five per delivery state, at most ten per channel. Their own
messages, suppressed tags, and posts that are hidden, removed, moved or under
such a post are left out. Current channel access applies to owners like any
member. The response has no names or text. The Mac joins ids to saved content.

Where public configuration advertises `desktop_read_sync: true`, the Mac can
add `desktop_read_sync=1` to an authorization with `access_type=offline` and
`prompt=consent`. It goes with either exactly `scope=member:read`, or the
posting request above. The consent screen shows a separate checkbox, checked
to begin with, and nothing is granted until the member allows the sign-in.
Unchecking it completes the same sign-in without read sync. Four hours and 30
days both work. The requested scope does not change.

When allowed, the exchange and every renewal include `community.slug` and a
non-secret UUID `read_sync_id`, distinct from `posting_id`. When absent, read
sync is off, and only a new browser approval can turn it on. Settings →
Account → Desktop sign-ins names it.

The Mac sends exactly `{through_at_ms, channel_id, read_sync_id}` to
`POST /apps/v1/member/channels/:slug/mark_read` with a UUID
`Idempotency-Key`. `through_at_ms` is a positive safe integer, capped at the
newest readable activity. The position only moves forward. It returns
`{advanced, seen_through_at_ms}`. A retry returns its first result.

| Result | Meaning |
|---|---|
| 400 `invalid_request` | A missing, extra or malformed field |
| 403 `insufficient_scope` | This sign-in has no read sync, or the body has no approval |
| 403 `read_sync_approval_changed` | `read_sync_id` belongs to another approval |
| 404 `resource_not_found` | The slug is unreadable or now names another channel |
| 409 `idempotency_key_conflict` | The key was used with different fields |

The approval and channel are checked again on retries. Any other write under
read sync alone is refused. Clients without these fields keep the ordinary
`mark_read` under `member:write`.

##### Members and profiles on the Mac

Where public configuration advertises `desktop_members: true`, the Mac can add
`desktop_members=1` to an authorization with `access_type=offline` and
`prompt=consent`. It goes with exactly `scope=member:read`, or the posting
request above, and with or without `desktop_read_sync=1`. Any other shape is
refused. The consent screen says this Mac can show the member directory and the
profiles people share. There is no checkbox, and declining read sync on the
same screen does not change it. Four hours and 30 days both work. The requested
scope does not change.

When allowed, the exchange and every renewal include `community.slug` and a
non-secret `directory_id` naming this sign-in. It stays the same across
renewals. An approval without it never gains it, and every other client is
refused both endpoints with 403 `insufficient_scope`.

`GET /apps/v1/member/members` returns `Page<Member>`, 1 to 50 at a time. The
owner is first, then everyone listed in the order they joined. A page can be
short or empty and still have a `next_cursor`. Continue until it is null. A
cursor belongs to one viewer and one owner. After ownership moves it answers
400 `invalid_cursor`, and the list starts again.

```ts
type Member = {
  member_id: string          // the membership, or "owner"
  user_id: string            // the same pusr_ ID as a channel author
  name: string
  role: "owner" | "admin" | "moderator" | "member"
  you: boolean
  working_on: string | null  // an approved goal
  here_now: boolean
  avatar_url: string | null
  avatar_focus_x: number
  avatar_focus_y: number
  avatar_zoom: number
}

type MemberProfile = Member & {
  handle: string | null
  bio: string | null
  links: { youtube: string; x: string; instagram: string }  // "" when absent
  facts: { kind: string; label: string; body: string }[]
  in_common: string[]
  can_message: boolean
}
```

`GET /apps/v1/member/members/:member_id` returns `MemberProfile`, or 404
`resource_not_found` for anyone not listed now. Both use Studio's own rules
(`communityMemberProfiles`): the newest membership must be active or on payment
hold, and blocked people are left out. Only facts the person approved appear.
There are no emails, account IDs, plans, notes or other communities.
`can_message` applies the direct message rule within this community, so it is
false for yourself, someone on hold, and a block in either direction. Sending
is a separate approval: see the
[Mac Inbox contract](mac-inbox-api-v1.md#first-messages).

##### Files, reactions and edits on the Mac

Where public configuration advertises `desktop_media: true`, the Mac can add
`desktop_media=1` to an authorization with `access_type=offline` and
`prompt=consent`. It goes with exactly `scope=member:read`, or the posting
request above, and with or without `desktop_read_sync=1` and
`desktop_members=1`. Any other shape is refused. There is no checkbox. The
consent screen says this Mac can open files attached to posts and replies, and,
with posting, that it can add files and reactions and edit what the member
wrote. The requested scope does not change.

When allowed, the exchange and every renewal include `community.slug` and a
non-secret `media_id` naming this sign-in. An approval without it never gains
it. Every other client is refused the file endpoints.

Every thread and reply read by a registered Mac sign-in, with or without this
approval, has two more fields, and `text` is exactly what was written: `""` for
a message that is only files. Other clients keep their shape.

```ts
edited_at_ms: number | null  // the last edit of the words, here or in Studio
has_files: boolean
attachments?: {              // only with media_id
  id: string; name: string; mime: string; size: number; width?: number; height?: number
}[]
```

`attachments` can be empty while `has_files` is true, for an old file that
Polynet holds no protected copy of. When an older Mac approval reads a
files-only post, the preview says “Shared attachment” and omits the filenames.

`GET /attachments/:id` returns the bytes as `application/octet-stream`, private
and uncached, through the web edge only. It never redirects. Current access to
the member's seat, the room and the message is checked before and after storage
answers. Anything not readable now is 404 `resource_not_found`.

`POST /attachments` takes the bytes as the body, a UUID `Idempotency-Key`,
`Content-Type`, and these headers:

| Header | Value |
|---|---|
| `X-Polynet-Posting-Id` | this approval's `posting_id` |
| `X-Polynet-Channel-Id` | the channel's ID |
| `X-Polynet-Root-Id` | the thread's ID, only for a file on a reply |
| `X-Polynet-File-Name` | the name, percent-encoded, up to 255 UTF-16 units without path separators or control characters |

It answers 201 `{attachment}`, or 200 with the same one when the key is sent
again. The type is read from the bytes. Limits are those of Studio
(`shared/communityAttachmentPolicy.ts`): 25 MiB an image, 50 MiB audio or
video, 5 MiB anything else. Nothing is posted. An unsent file is deleted after
30 minutes, and a person can have 16 unsent across all their devices.

To send, add `attachment_ids` (up to 8, each once) to the posting request.
`text` can then be `""`. Each file must come from the same approval, room and
thread and be unsent, or nothing is posted. After a lost response, replay
the identical send with its original key. Only a definitive 409
`attachment_unavailable` allows the Mac to retry each upload under its
existing key and send the resulting file IDs with that same message key.
The server always checks for a completed message before checking for expired
uploads.

To react, add `posting_id` and `channel_id` to `POST /reactions`. A retry
answers with the reactions as they are now.

`POST /edits` takes exactly `{target_type, target_id, text, posting_id,
channel_id, expected_edited_at_ms}` and answers with the whole thread or reply.
`expected_edited_at_ms` is the `edited_at_ms` the member was looking at, `null`
if never edited. Only the author can edit, and not what the Guide wrote for
them. Files and existing mentions stay. New mentions, HTML tags and embedded
images are refused, and an edit notifies no one. A message cannot be emptied or
deleted here. A retry answers with the message as it is now.

| Result | Meaning |
|---|---|
| 400 `invalid_request` | A missing, extra or malformed field or header, or a new mention in an edit |
| 403 `insufficient_scope` | This sign-in did not disclose files, reactions and edits |
| 403 `participation_denied` | Not the author, or the member cannot post here now |
| 404 `resource_not_found` | Not readable now, or in another room than `channel_id` |
| 409 `posting_approval_changed` | `posting_id` belongs to another approval. Reactions and edits say so on retries too |
| 409 `edit_conflict` | Edited since `expected_edited_at_ms` |
| 409 `attachment_unavailable` | A file is expired, already sent, or uploaded for somewhere else |
| 409 `operation_in_progress` | The same upload is still running |
| 413 `payload_too_large`, 415 `unsupported_media_type` | Over the limit, or an image type whose bytes are not one |
| 429 `rate_limited` | Too many requests or unsent files |

To renew, send JSON with only `grant_type: "refresh_token"`, `client_id`
and `refresh_token` to `POST /apps/v1/oauth/token` from the registered
origin. Renewal opens after three hours. An earlier attempt receives 429 and
`Retry-After`. A successful response replaces both credentials and includes
the same app-specific user ID, community slug, scope and remaining lifetimes.
The bearer lasts at most four hours and cannot outlive the original deadline.
Reusing a spent renewal credential ends the sign-in. If the replacement is
lost, return to browser consent. Either current credential can be revoked at
`POST /apps/v1/oauth/revoke`. Settings → Account can end this sign-in
independently of the Mac. Offline copies remain readable.

### Revocation behavior

| Event | Enforcement |
|---|---|
| Creator logout | Atomically revoke exact member session |
| Creator disconnects app | Existing `revokedAt` immediately invalidates all sessions |
| App secret rotation | Increment `memberSessionGeneration` |
| Callback removed | Require the original callback to remain registered |
| Member leaves, is removed, lapses or enters payment hold | Deny immediately and invalidate generation |
| Block | Deny immediately and invalidate generation |
| Membership reacquired | Require a fresh session |
| Community archive/restore | Compare lifecycle generation |
| PolyNet logout | Revoke sessions associated with that verified WorkOS session |

Integrate generation changes into [communityMembershipLifecycle.ts:104–119,271–285](../../convex/communityMembershipLifecycle.ts:271), direct commerce reactivation in [communityCommerce.ts:630](../../convex/communityCommerce.ts:630), and blocking in [communityAdmin.ts:1314](../../convex/communityAdmin.ts:1314).

Bind Studio logout to a verified session ID. [httpAuth.ts:744–779](../../convex/httpAuth.ts:744) currently revokes WorkOS upstream. Extend that flow and maintain a local revocation fence so a still-valid signed access token cannot issue new delegated codes after logout.

An indexed, bounded cleanup job handles expired session records. Enforcement never depends on cleanup succeeding.

## 2.6 Authorization request

```http
GET https://www.polynet.ai/oauth/authorize
  ?response_type=code
  &client_id=app_...
  &redirect_uri=https%3A%2F%2Feoncity.io%2Fapi%2Fauth%2Fcallback
  &code_challenge=...
  &code_challenge_method=S256
  &state=...
  &scope=member%3Aread%20discussion%3Awrite%20guide%3Achat
```

Modify:

- [WebConnectedAppAuthorizePage.tsx:59–90,152–169,238–306](../../apps/web/src/components/WebConnectedAppAuthorizePage.tsx:59)
- [cloudConnectedAppsGateway.ts:74](../../shared/cloudConnectedAppsGateway.ts:74)
- Both authorization functions in `connectedApps.ts`.

The consent screen shows the verified app name, callback origin, community, identity disclosure and each requested permission. Guide consent explicitly explains that messages entered through the creator’s app pass through its server.

For delegated consent, require membership before approval. Preserve the existing setup and join return flow through [webAppRouteState.ts:312](../../shared/webAppRouteState.ts:312).

Enforce eligibility again in the approval mutation and exchange mutation.

## 2.7 Code exchange

Existing endpoint, JSON and form encoding retained.

```http
POST /apps/v1/oauth/token
Authorization: Bearer psk_...
Content-Type: application/json
```

```json
{
  "grant_type": "authorization_code",
  "code": "pcode_...",
  "redirect_uri": "https://eoncity.io/api/auth/callback",
  "code_verifier": "..."
}
```

Without scopes, return the existing response unchanged.

With approved delegated scopes:

```json
{
  "user": {
    "id": "pusr_...",
    "email": "member@example.com",
    "email_verified": true,
    "name": "Alex",
    "avatar_url": null
  },
  "access": {
    "allowed": true,
    "tier": {"key": "member", "name": "Membership"},
    "grants": ["community"]
  },
  "member_token": "pmem_...",
  "token_type": "PolynetMember",
  "expires_in": 28800,
  "scope": "member:read member:write guide:chat"
}
```

Generate the raw token in the HTTP action and pass its hash into the exchange mutation. Consume the code, verify the current app secret hash, validate generations, establish identity and insert the session atomically.

A replayed code must never create a second session.

## 2.8 Revocation endpoint

```http
POST /apps/v1/oauth/revoke
Authorization: Bearer psk_...
Content-Type: application/json
```

```json
{"token":"pmem_..."}
```

Return `200 {}` for a valid app regardless of whether the supplied member token exists, expired or was already revoked. A different app cannot revoke it.

---

# 3. Permission and security architecture

## 3.1 One server-derived actor

Create `convex/connectedAppMemberAccess.ts` as a shared, directly imported domain helper.

```ts
type ConnectedMemberActor = {
  appId: string
  sessionId: Id<"connectedAppMemberSessions">
  communityId: Id<"communities">
  userId: Id<"users">
  pairwiseUserId: string
  scopes: readonly MemberScope[]
  principalKind: "community_app"
  lens: "member_site"
}
```

Every member operation must resolve this actor from the stored session and app.

The actor resolver checks:

1. Exact app-secret and member-token hashes.
2. Unique, active app and session.
3. Matching app, community and user.
4. Expiration and revocation generations.
5. Active community and current ownership or membership.
6. Current block, entitlement and account status.
7. Required scopes.
8. Resource-level authorization.

Resource IDs never select the actor or mounted community.

Writes perform these checks in the mutation that changes product state. An earlier HTTP query is insufficient.

## 3.2 Critical privilege inheritance bug

The current executor explicitly maps a community app to a human.

[polynetCanonicalExecutor.ts:712–714](../../convex/polynetCanonicalExecutor.ts:712)

```ts
return principalKind === "community_app"
  ? "human"
  : principalKind
```

[communityChannelAccess.ts:44–52](../../convex/communityChannelAccess.ts:44) subsequently restores owner/admin privileges.

[communityChannelAccess.ts:75–83](../../convex/communityChannelAccess.ts:75) grants managers restricted-room visibility and manager-only publishing.

The existing authority layer correctly suppresses builder and moderation permissions at [polynetAuthority.ts:59–74](../../shared/polynetAuthority.ts:59). That protection is lost when a downstream helper reconstructs the actor.

### Required fix

Add `"community_app"` to `ChannelActorKind`, both runtime kind allowlists and [communityChannelValidators.ts:7](../../convex/communityChannelValidators.ts:7).

```ts
function channelActorKind(kind: PolynetPrincipalKind) {
  return kind
}
```

During actor construction:

```ts
const delegated = kind === "community_app"

const membership =
  delegated || !isOwner
    ? await getUniqueCommunityMembershipByPair(args)
    : null

const isManager =
  !delegated && (isOwner || membership?.role === "admin")
```

During capability evaluation, independently enforce:

```ts
const manager =
  actor.kind !== "community_agent" &&
  actor.kind !== "community_app" &&
  actor.isManager === true
```

A delegated founder can enter a restricted room only through an independently valid participant grant. An owner without a membership-backed seat gets ordinary shared-channel visibility.

### Additional bypasses requiring the same fix

| Source | Problem |
|---|---|
| [communityInteractions.ts:154–157](../../convex/communityInteractions.ts:154) | Composer rebuilds a human or agent actor |
| [communityInteractions.ts:966,1073,1124,1262](../../convex/communityInteractions.ts:1262) | Thread reads and reactions reconstruct default actor |
| [communityAttention.ts:1070](../../convex/communityAttention.ts:1070) | Read acknowledgement reconstructs default actor |
| [communityPodFacts.ts:38](../../convex/communityPodFacts.ts:38) | Pod visibility reconstructs default actor |
| [communityPods.ts:1055](../../convex/communityPods.ts:1055) | Owner automatically reported as a pod member |
| [communityEventAudience.ts:43](../../convex/communityEventAudience.ts:43) | Pod event access inherits manager |
| [communityResources.ts:575–592,944–957](../../convex/communityResources.ts:575) | Managers can see draft content |
| [communityCallRooms.ts:258](../../convex/communityCallRooms.ts:258) | Host eligibility re-derived from actual role |
| [communityAgent.ts:90–95](../../convex/communityAgent.ts:90) | Private Guide selects builder lens for owners |

Extract actor-aware domain functions from the existing authenticated wrappers. Keep actor selection internal. Public Convex endpoints must never accept a client-controlled `actorKind` or privilege flag.

## 3.3 Lens changes

[shared/lens.ts:109–164](../../shared/lens.ts:109) already permits several necessary member actions.

| Operation | Decision |
|---|---|
| Read channels and discussions | Existing member visibility |
| Create post and reply | Existing participation authority plus narrowed channel actor |
| `react` | Existing |
| `mark_read` | Existing |
| `lesson_done` | Existing |
| Read pods | Existing |
| `request_join_pod` | Add `member_site` |
| Join call | Add narrow `join_call` action |
| Start Guide turn | Add narrow `guide_private` action |
| Respond to app Guide card | Add narrow `guide_answer` action |
| Builder operations | Deny |
| Moderation | Deny |
| Personal memory editing | Deny |
| Raw community notes | Deny |
| DMs and arbitrary repository access | Outside Phase 1 |

Keep `LENS_TOOLS.member_site = []` at [lens.ts:195](../../shared/lens.ts:195).

The connected app receives typed member operations. It never receives generic `polynet_read`, `polynet_call`, `polynet_write` or search access.

The authenticated Guide gets a server-constrained subset of member-private tools. Its existing ability to consult community knowledge internally does not provide a raw notes API.

## 3.4 App-scoped receipts

[polynetCanonicalReceipts.ts:22–40](../../convex/polynetCanonicalReceipts.ts:22) currently identifies a receipt by:

```text
communityId + userId + principalKind + toolName + idempotencyKey
```

Two apps acting for the same member could collide.

Preserve the existing index and introduce a deterministic internal key:

```ts
const storedKey = "appv1:" + await sha256Hex(
  JSON.stringify([
    appId,
    communityId,
    userId,
    clientIdempotencyKey,
  ])
)
```

Add optional `connectedAppId` to the receipt row for audit attribution. Use the same scoped key for reservation, completion, failure, downstream composer keys and budget replay.

Fingerprint the normalized route, path parameters and body using SHA-256. Reject changed payloads with `409 idempotency_key_conflict`.

Do not include the session ID in the key. A fresh session must be able to retry the same logical operation.

For simple writes, extract transaction-local receipt helpers and perform authorization, receipt lookup, budget consumption, domain change and completion in one mutation.

For asynchronous Guide execution and room handoffs, reserve an operation ID, persist its state and use the existing 60-second lease and attempt-owner semantics.

**Subtle trap:** `setLessonDoneInternal` currently treats setting a boolean as intrinsically retry-safe. An old retried `done=true` request arriving after a newer `done=false` can reverse the newer choice. Durable app receipts prevent this.

## 3.5 Budgets

[operationCatalog.ts:240–256](../../shared/operationCatalog.ts:240) already defines useful limits.

[operationCatalog.ts:306](../../shared/operationCatalog.ts:306) charges reads only for `ownAi`.

[polynetCanonicalExecutor.ts:4415–4426](../../convex/polynetCanonicalExecutor.ts:4415) currently sets that flag only for external MCP.

Introduce an explicit `connectedApp` budget surface.

| Operation | Per minute | Per day | Source |
|---|---:|---:|---|
| Reads, including Guide polling | 120 | 5,000 | Existing `read` |
| Posts and replies | 10 | 100 | Existing `post` |
| New posts per channel | 1 | — | Existing `post_channel` |
| Reactions, progress, pod requests | 30 | 500 | Existing `light` |
| Read acknowledgements | 60 | 2,000 | Proposed `app_ack` |
| Guide turns | 10 | 100 | Proposed `app_guide` |
| Approval responses | 30 | 500 | Existing `light` |
| Call handoffs | 5 | 30 | Proposed `app_call` |

Keep existing per-user limits shared across apps so registering additional apps cannot multiply capacity.

Add an app-wide abuse ceiling using a separate app-indexed counter or the edge rate limiter. The current [accessBudgets.ts:27–67](../../convex/accessBudgets.ts:27) keys counters by user, budget and scope. Adding an app ID to its scope alone would still produce per-user counters.

Guide inference also passes all existing funding admission, spend reservation, allowance, prepaid boost and settlement checks.

Rates never replace financial enforcement.

---

# 4. Public HTTP contract

Base URL is the community’s existing `POLYNET_API_ORIGIN` from Settings → Your app.

Register routes through [httpConnectedApps.ts:26](../../convex/httpConnectedApps.ts:26) and its existing registration in [http.ts:288](../../convex/http.ts:288).

## Common contract

Every route below requires both credentials.

- JSON, UTF-8 and `Cache-Control: private, no-store`.
- Strict request schemas. Reject unknown fields.
- Maximum request body of 32 KiB.
- Every POST requires `Idempotency-Key`, matching `[A-Za-z0-9._:-]{8,128}`.
- GET requests never mutate product state.
- IDs are opaque. Community/user identifiers cannot be supplied to select authority.
- Dates use ISO 8601 UTC unless explicitly suffixed `_ms`.
- All lists return `{items:T[],next_cursor:string|null}`.
- Pagination uses `limit=20` by default, range 1–50, and optional `cursor`.

Issue authenticated opaque cursors bound to app, member, community, route and filters. Include a stable position with an ID tie-breaker, or wrap the native Convex continuation cursor. Recheck authorization on every page.

Existing timestamp-only pagination needs care. [communityEvents.ts:429–442](../../convex/communityEvents.ts:429) advances by `lastStartsAt + 1`, which can skip simultaneous events. [communityChannelCore.ts:951–965](../../convex/communityChannelCore.ts:951) similarly uses a strict timestamp boundary.

## 4.1 Response types

These are the public DTOs. They intentionally omit internal auth subjects, database user IDs, manager flags, billing records and runtime details.

```ts
type Page<T> = {
  items: T[]
  next_cursor: string | null
}

type Access = {
  allowed: true
  tier: { key: string; name: string } | null
  grants: string[]
}

type Me = {
  user: {
    id: string
    name: string | null
    avatar_url: string | null
  }
  community: {
    slug: string
    name: string
  }
  access: Access
  scopes: MemberScope[]
  guide: {
    available: boolean
    name: string
  }
}

type Channel = {
  id: string
  slug: string
  name: string
  description: string | null
  access: "shared" | "private"
  can_post: boolean
  can_reply: boolean
  pinned_root_id: string | null
  seen_through_at_ms: number | null
}

type Author = {
  name: string
  avatar_url: string | null
  kind: "member" | "guide"
  is_self: boolean
}

type Reaction = {
  emoji: string
  count: number
  mine: boolean
}

type Post = {
  id: string
  channel_id: string
  author: Author
  text: string
  created_at: string
  edited_at: string | null
  via_ai: boolean
  reply_count: number
  reactions: Reaction[]
}

type Reply = Omit<Post, "reply_count"> & {
  thread_id: string
}

type Course = {
  id: string
  title: string
  description: string | null
  lesson_count: number
  completed_count: number
}

type LessonSummary = {
  id: string
  course_id: string
  title: string
  position: number
  done: boolean
}

type Lesson = LessonSummary & {
  body_md: string
  links: { title: string; url: string }[]
}

type Pod = {
  slug: string
  name: string
  purpose: string
  inside: boolean
  admission: "request" | "paid" | "member"
  request_status: "pending" | "waitlist" | null
}

type EventOccurrence = {
  event_id: string
  is_recurring_instance: boolean // Later date, even when the original is outside this page or window
  title: string
  description_md: string | null
  starts_at: string
  ends_at: string | null
  timezone: string
  pod_slug: string | null
  provider: "polynet" | "external"
  external_url: string | null
}

type RoomStatus = {
  can_join_now: boolean
  blocked_reason:
    | "not_polynet_room"
    | "plan_required"
    | "not_configured"
    | "too_early"
    | "ended"
    | "room_full"
    | "monthly_limit_reached"
    | null
  recording: boolean
  transcription: boolean
  call_visibility: "members" | "hosts_only"
}

type RoomJoin = {
  join_url: string
  expires_at: string
  role: "participant"
}
```

## 4.2 Endpoint inventory

All paths below are relative to `/apps/v1/member`.

`P` means the common cursor and limit parameters.

| Method and path | Scope | Request | Response |
|---|---|---|---|
| `GET /me` | `member:read` | None | `Me` |
| `GET /channels` | `member:read` | `P`, `section=shared\|private`, default shared | `Page<Channel>` |
| `GET /channels/:slug/threads` | `member:read` | `P` | `Page<Post>` |
| `POST /channels/:slug/threads` | `member:write` | `{text}` | `201 MemberThread` |
| `GET /threads/:id` | `member:read` | None | `MemberThread` |
| `GET /threads/:id/replies` | `member:read` | `P` | `Page<MemberReply>` |
| `POST /threads/:id/replies` | `member:write` | `{text}` | `201 MemberReply` |
| `POST /reactions` | `member:write` | `{target_type,target_id,emoji,on}` | `{target_type,target_id,reactions:MemberReaction[]}` |
| `POST /edits` | [Files, reactions and edits on the Mac](#files-reactions-and-edits-on-the-mac) only | See there | `MemberThread` or `MemberReply` |
| `POST /attachments` | [Files, reactions and edits on the Mac](#files-reactions-and-edits-on-the-mac) only | Bytes | `{attachment}` |
| `GET /attachments/:id` | [Files, reactions and edits on the Mac](#files-reactions-and-edits-on-the-mac) only | None | Bytes |
| `POST /channels/:slug/mark_read` | `member:write`, or [read sync on the Mac](#mentions-and-read-positions-on-the-mac) | `{through_at_ms?}` | `{advanced,seen_through_at_ms}` |
| `GET /members` | [Members on the Mac](#members-and-profiles-on-the-mac) only | `P` | `Page<Member>` |
| `GET /members/:member_id` | [Members on the Mac](#members-and-profiles-on-the-mac) only | None | `MemberProfile` |
| `GET /courses` | `member:read` | `P` | `Page<MemberCourse>` |
| `GET /courses/:id` | `member:read` | None | `MemberCourse` |
| `GET /courses/:id/lessons` | `member:read` | `P` | `Page<MemberLessonSummary>` |
| `GET /lessons/:id` | `member:read` | None | `MemberLesson` |
| `GET /courses/:id/progress` | `member:read` | `P` | `Page<MemberLessonSummary>` plus `{completed_count,lesson_count,next_lesson_id}` |
| `POST /lessons/:id/progress` | `member:write` | `{done:boolean}` | `{lesson_id,course_id,done,completed_count,lesson_count,next_lesson_id}` |
| `GET /pods` | `member:read` | `P` | `Page<Pod>` |
| `GET /pods/:slug` | `member:read` | None | `Pod` |
| `POST /pods/:slug/request_join` | `member:write` | `{}` | `{pod,status:"pending"\|"waitlist"\|"member"}` |
| `GET /events` | `member:read` | `P`, `from?`, `to?` | `Page<EventOccurrence>` |
| `GET /events/:id` | `member:read` | `occurrence_starts_at` | `EventOccurrence` |
| `GET /events/:id/call_room` | `member:read` | `occurrence_starts_at` | `RoomStatus` |
| `POST /events/:id/call_room_join` | `member:write` | `{occurrence_starts_at}` | `RoomJoin` |
| `GET /guide/thread` | `guide:chat` | `P` | `GuideThread` |
| `POST /guide/turns` | `guide:chat` | `{text,surface_context?}` | `202 GuideTurn` |
| `GET /guide/turns/:id` | `guide:chat` | None | `GuideTurn` |
| `GET /guide/approvals` | `guide:chat` | `P` | `Page<GuideApproval>` |
| `POST /guide/approvals/:id/answer` | `guide:chat` (+ `member:write`) | `{answer:"yes"\|"no"}` | `202 GuideAnswer` |

### Input constraints

- Post and reply text must contain 1–8,000 characters after normalization. Existing bound is [communityInteractionBundlesCore.ts:123](../../convex/communityInteractionBundlesCore.ts:123).
- Reactions use `target_type="root"|"reply"`, one supported emoji up to 32 characters and explicit boolean `on`.
- Outside the [Mac approval](#files-reactions-and-edits-on-the-mac), reject attachments. Everywhere, reject structured mentions, `@everybody` broadcasts, caller-selected authoring modes and arbitrary HTML in Phase 1 writes.
- `through_at_ms` must be a safe nonnegative integer, bounded by current time and readable state.
- Event timestamps require offsets. Default event window includes ongoing events and the next 30 days. Maximum requested window is 90 days.
- Render Markdown using a safe renderer with an allowlist of link protocols. Never expose unpublished resource material or raw storage credentials.

## 4.3 Domain ownership

| API area | Canonical implementation |
|---|---|
| Me | [communityCore.ts:1427](../../convex/communityCore.ts:1427), [communityTiers.ts:232](../../convex/communityTiers.ts:232) |
| Channels | [communityChannelCore.ts:336](../../convex/communityChannelCore.ts:336) |
| Posts and replies | [communityInteractions.ts:140,950,1059,1107](../../convex/communityInteractions.ts:140) |
| Reactions | [communityInteractions.ts:1272–1340](../../convex/communityInteractions.ts:1272) |
| Read cursor | [communityAttention.ts:1066](../../convex/communityAttention.ts:1066) |
| Courses and lessons | [communityResources.ts:556,909](../../convex/communityResources.ts:556) |
| Progress | [communityLessonProgress.ts:138,174,285](../../convex/communityLessonProgress.ts:138) |
| Pods | [communityPodFacts.ts:29,80](../../convex/communityPodFacts.ts:29), [communityPods.ts:1043](../../convex/communityPods.ts:1043) |
| Events | [communityEvents.ts:392,445](../../convex/communityEvents.ts:392) |
| Calls | [communityCallRooms.ts:218,365,485](../../convex/communityCallRooms.ts:218) |

Reuse the underlying domain functions directly where possible. Extract internal actor-aware helpers where the current wrapper requires a Studio-authenticated Convex identity.

For progress, use `communityLessonProgress` and its `communityCourseProgress` projection. Preserve existing heartbeat and journey effects.

For pods, listed outsiders receive only the public pod summary. Hidden pods require a live seat, including activation-sequence and plan-seat validation. A paid pod request returns `409 pod_payment_required` and a first-party admission link.

## 4.4 Canonical errors

```json
{
  "error": {
    "code": "rate_limited",
    "message": "Try again shortly.",
    "request_id": "req_...",
    "retry_after_ms": 42000
  }
}
```

| HTTP | Codes |
|---|---|
| 400 | `invalid_request`, `invalid_cursor`, `invalid_idempotency_key`, `invalid_surface_context` |
| 401 | `app_secret_required`, `app_secret_invalid`, `member_token_required`, `member_session_invalid`, `member_session_expired` |
| 403 | `insufficient_scope`, `member_access_denied`, `participation_denied`, `approval_required`, `guide_plan_required` |
| 404 | `resource_not_found`, `guide_turn_not_found`, `approval_not_found` |
| 409 | `idempotency_key_conflict`, `operation_in_progress`, `pod_payment_required`, `approval_expired`, `approval_already_answered`, `guide_turn_active`, `call_room_unavailable` |
| 413 | `payload_too_large` |
| 415 | `unsupported_media_type` |
| 429 | `rate_limited`, `guide_budget_exhausted` |
| 503 | `guide_unavailable`, `provider_unavailable`, `service_unavailable` |

Hidden and cross-community objects return the same `404` as missing objects.

Return `Retry-After` for time-bounded failures. Never return raw Convex exceptions, internal plan accounting or provider response bodies.

---

# 5. Call-room integration

## Existing behavior

[communityCallRooms.ts:611–620](../../convex/communityCallRooms.ts:611) currently returns:

```ts
{
  auth_token: string
  meeting_id: string
  title: string
  is_host: boolean
  transcribe_on_end: boolean
  record_on_start: boolean
  call_visibility: "members" | "hosts_only"
  guide_name: string
}
```

The Studio client uses `auth_token` directly in `RealtimeKitClient.init()` at [KitCallRoomModal.tsx:292–302](../../apps/web/src/v1/KitCallRoomModal.tsx:292).

The token is a sensitive participant capability. The current provider request also selects a host preset and sends an internal user ID at [communityCallRooms.ts:574–577](../../convex/communityCallRooms.ts:574).

## Recommended Phase 1 design

Return a **PolyNet-hosted room handoff**.

```json
{
  "join_url": "https://www.polynet.ai/c/example/call#handoff=...",
  "expires_at": "2026-12-12T20:01:00Z",
  "role": "participant"
}
```

Implement a dedicated new `connectedAppCallHandoffs` table containing the token hash, session, app, user, community, event, occurrence, creation time, expiration and optional redemption time. Index by token hash and expiration.

- 60-second lifetime.
- Single use.
- Bound to the authenticated PolyNet user, delegated session and occurrence.
- Require the matching first-party PolyNet identity before redemption.
- Exchange the fragment value by POST and immediately remove it from browser history.
- Validate active membership, pod visibility, event occurrence, cancellation, plan, room capacity and join window again.
- Force `isHost=false` before computing the join window and constructing the participant preset.
- Reuse the current meeting creation, first-join race handling and provider participant code.
- Deliver RealtimeKit credentials exclusively to the first-party room client.

This accommodates Eon City’s strict `connect-src 'self'` requirement and keeps the creator server out of the meeting credential path.

A retry of the original handoff request returns the same logical operation. If issuing a replacement capability is necessary, invalidate the previous one atomically. Never store plaintext provider tokens in canonical receipts.

---

# 6. Authenticated Guide

This is the most sensitive part of Phase 1.

## 6.1 Actual runtime architecture

The current [httpRuntimeRoutes.ts:40–95](../../convex/httpRuntimeRoutes.ts:40) handles runtime cancellation. It is not the turn execution endpoint.

The active path is:

```text
Studio
 → polynet-web agentProxy
 → polynet-agent router
 → CommunityAgentDO
 → Convex /runtime/agent_do/admit
 → Convex /runtime/agent_do/tool
 → Convex /runtime/agent_do/park
 → Convex /runtime/agent_do/resume
 → Convex /runtime/agent_do/settle
```

| Source | Relevant behavior |
|---|---|
| [agentProxy.ts:63–125](../../workers/polynet-edge/src/agentProxy.ts:63) | First-party authentication and CSRF |
| [router.ts:49–78](../../workers/polynet-agent/src/router.ts:49) | Bridge secret, actor bearer and DO routing |
| [communityAgentDo.ts:978–1075](../../workers/polynet-agent/src/communityAgentDo.ts:978) | Turn and SSE execution |
| [httpAgentDoBridge.ts:1627–1686](../../convex/httpAgentDoBridge.ts:1627) | Convex runtime bridge endpoints |
| [runtimeTurnResolution.ts:222–257,332–370](../../convex/runtimeTurnResolution.ts:222) | Authentication, ownership and persisted conversation |
| [threads.ts:717–750](../../convex/threads.ts:717) | Canonical member conversation |
| [threads.ts:2280,2554,2760,2865](../../convex/threads.ts:2280) | Atomic settlement, parking and resumption |

## 6.2 Execution choice

Use **asynchronous HTTP submission with status polling**, retaining the existing streaming runtime internally.

```http
POST /apps/v1/member/guide/turns
Idempotency-Key: 1091451e-...
```

```json
{
  "text": "Help me write a question for the Forum.",
  "surface_context": {
    "location": "forum",
    "channel": "forum"
  }
}
```

```json
{
  "id": "turn_...",
  "status": "queued",
  "message": null,
  "approval_id": null,
  "error": null,
  "poll_after_ms": 3000
}
```

The SDK polls at 1.5, 2, 3 and then 5-second intervals while the UI is active. Resume from the same turn ID after navigation or a network failure.

Avoid placing a long-lived SSE dependency across the creator Worker, Convex HTTP action, edge proxy and agent runtime.

## 6.3 Runtime implementation

Add a narrow `connectedAppGuideTurns` table.

```ts
{
  appId: string
  sessionId: Id<"connectedAppMemberSessions">
  communityId: Id<"communities">
  userId: Id<"users">
  threadId: Id<"threads">
  turnId: string
  runId: string
  userMessageKey: string
  surfaceContext: ValidatedSurfaceContext
  status:
    | "queued"
    | "running"
    | "waiting_for_approval"
    | "completed"
    | "failed"
    | "cancelled"
  approvalId?: Id<"communityGuideQuestions">
  assistantMessageKey?: string
  errorCode?: string
  createdAt: number
  updatedAt: number
}
```

Indexes:

- `by_app_user_turn`
- `by_run`
- `by_thread_createdAt`
- `by_status_updatedAt`

Reuse `threads`, `cloudMessages`, `runtimeRuns`, funding receipts and `communityGuideQuestions` as the authoritative conversation and execution records.

The extra table tracks delegation, app visibility and dispatch state.

### Submission sequence

1. Resolve live app member, scopes, community and Guide availability.
2. Reserve the operation and Guide budget.
3. Reuse the conversation creation core behind `ensureCommunityAgentConversationForTrustedUserInternal`.
4. Persist the user message through the trusted-owner handler behind [threads.ts:1164](../../convex/threads.ts:1164).
5. Generate server-owned run and message keys.
6. Record the delegated turn and schedule an internal dispatch action atomically.
7. Return `202`.
8. Dispatch through a new, private, authenticated Worker route into the existing `CommunityAgentDO` turn runner.
9. Expose only persisted public message projections and permitted approval state.

### Delegated execution authentication

The current bridge expects a WorkOS-authenticated actor. A member token is not a WorkOS JWT.

Add a separate internal dispatch mechanism:

- Convex mints a short-lived, random, single-use dispatch ticket bound to the delegated turn.
- A protected `polynet-web` dispatch handler forwards it over the existing `AGENT_WORKER` service binding.
- Require independent server authentication for this route. Never accept a browser cookie or creator app secret there.
- The agent Worker calls the Convex bridge using a run-bound delegated execution credential alongside the existing bridge authentication.
- Convex validates the ticket and stored turn to derive the actor.
- Bind execution authorization to the approved app, session, member, thread, community, run and tool ceiling.
- Revalidate during admission, every tool execution, approval and resume.
- Permit authenticated settlement of already-incurred provider usage after revocation, while refusing further effects and disclosure.

Keep the existing WorkOS authentication path unchanged for Studio.

Extract shared admission logic in `runtimeTurnResolution.ts` so a trusted delegated actor can use an internal owned-thread query. The current public `getCloudThreadByThreadKey` lookup requires an authenticated Convex identity.

Never fabricate a WorkOS session or forward `pmem_` as a Studio bearer.

## 6.4 Conversation privacy

**Do not return the member’s existing private Studio transcript to a creator-operated server.**

[threads.ts:719–727](../../convex/threads.ts:719) maintains one active community conversation per member. Reusing its unrestricted message history would expose previous private conversations, potentially including founder discussions.

Maintain one community agent identity and canonical member conversation, with an app-specific conversation projection.

Add optional server-written `connectedAppId` attribution to `cloudMessages`, `runtimeRuns` and `communityGuideQuestions`. Include indexes for bounded app-scoped reads.

- App-visible history includes only messages originating from the same app, user and community.
- Build delegated model context from that same app-scoped history.
- Exclude Studio-only messages, founder briefs, proactive messages, private attachments, other app messages and unrestricted personal memory.
- Isolate delegated DO execution state by app and member as well as community/thread. The existing DO name at [auth.ts:57–69](../../workers/polynet-agent/src/auth.ts:57) contains community and thread key. The canonical thread-key format itself does not contain a member ID.
- Do not let a new app turn dismiss a Studio approval or another app’s parked run.

Preserve internal conversation ownership and sequence validation. Add an app-specific history reader where necessary so filtering cannot violate persisted-history invariants or leak unfiltered working state.

## 6.5 Guide permission ceiling

At [communityAgent.ts:90–113](../../convex/communityAgent.ts:90), current user authority determines the private talk lens and recent approval context.

Delegated Guide execution must explicitly derive:

```ts
{
  lens: "member_private",
  relation: "member",
  reviewsJoins: false,
  moderatesPosts: false,
  delegatedAppId: trustedAppId
}
```

Apply the ceiling again in:

- [httpAgentDoBridge.ts:848–869](../../convex/httpAgentDoBridge.ts:848)
- [agentTools.ts:141–175](../../convex/agentTools.ts:141)
- The canonical executor’s authorization and downstream channel actor resolution.

Keep `community_agent_for_member` for actual authorship and existing AI safeguards. Carry a trusted delegation context that removes manager privileges and intersects allowed tools with app scopes at execution time.

Do not simply convert Guide actions into direct human app posts. That would lose agent attribution, AI posting rules and approvals.

## 6.6 Surface context

The existing [communityAgentSurfaceContext.ts:27–46](../../shared/communityAgentSurfaceContext.ts:27) understands PolyNet sections, not arbitrary creator locations.

Public input:

```ts
type AppSurfaceContext = {
  location: string
  channel?: string
  thread_id?: string
  course_id?: string
  lesson_id?: string
  pod_slug?: string
  event_id?: string
}
```

- `location` matches `[a-z][a-z0-9_-]{0,47}`.
- Maximum one primary object context, with validated parent relationships.
- Resolve all referenced objects through live member access.
- Reject unknown keys, instructions, HTML, URLs, caller-specified community identifiers and access claims.
- Treat the location as untrusted display context.

Translate server-side into the existing versioned community context and a bounded app-location field.

```json
{
  "version": 1,
  "kind": "community",
  "community_slug": "server-derived",
  "section": "chat",
  "app_location": "forum"
}
```

The generic SDK accepts any safe creator-defined location. Eon City supplies its own landmark keys.

## 6.7 Guide DTOs and approvals

```ts
type GuideMessage = {
  id: string
  role: "user" | "assistant"
  text: string
  created_at: string
}

type GuideThread = Page<GuideMessage> & {
  active_turn_id: string | null
}

type GuideTurn = {
  id: string
  status:
    | "queued"
    | "running"
    | "waiting_for_approval"
    | "completed"
    | "failed"
    | "cancelled"
  message: GuideMessage | null
  approval_id: string | null
  error: { code: string; message: string } | null
  poll_after_ms: number | null
}

type GuideApproval = {
  id: string
  turn_id: string
  kind: "post"
  question: string
  text: string
  destination: string
  expires_at: string
}

type GuideAnswer = {
  id: string
  turn_id: string
  status: "running" | "done" | "declined" | "failed"
  line: string | null
}
```

For Phase 1, expose only supported member-level post/reply cards generated within the same app. Do not expose moderation, builder, DM, MCP or unrelated Studio cards.

Existing approval logic:

- [communityGuideQuestions.ts:154–172](../../convex/communityGuideQuestions.ts:154) saves the exact request.
- [communityGuideQuestions.ts:266–293](../../convex/communityGuideQuestions.ts:266) claims the answer.
- [communityGuideQuestions.ts:313–337](../../convex/communityGuideQuestions.ts:313) executes the stored request.
- [shared/guideQuestions.ts:7](../../shared/guideQuestions.ts:7) establishes a 24-hour question lifetime.

Required changes:

1. Bind every delegated question to app, run and user.
2. Scope waiting-question replacement and recent answers to that app.
3. Accept only `yes` and `no`.
4. Ignore Studio’s global “always allow” preference for delegated posting.
5. Execute only the exact stored operation and payload.
6. Re-authorize the underlying action and current channel before performing it.
7. Preserve the delegated ceiling through the approval executor.
8. Resume the same parked DO run after recording the answer.
9. Denial or expiry performs no domain action.

**Trust limitation:** a creator controls its backend and can submit an approval response using a delegated token. If PolyNet requires cryptographic assurance of a human gesture, positive approval must use a PolyNet-hosted confirmation step. The API alone cannot prove that an untrusted creator displayed the card.

For Phase 1, I recommend a first-party confirmation handoff for positive approval when that assurance is required. The creator can render the card and initiate confirmation. Negative answers can be submitted directly.

## 6.8 Funding

Keep the existing founder-funded runtime, provider attestation, usage accounting and settlement.

[single_inference_provider_contract_proof.ts:12–56](../../scripts/single_inference_provider_contract_proof.ts:12) explicitly requires the founder-funded OpenAI runtime.

| Community state | Signed-in Guide behavior |
|---|---|
| Free | Show Guide unavailable |
| Guide | Existing reactive member Guide |
| Chief of Staff | Existing funded member Guide, same member ceiling |
| Allowance exhausted | Existing funding refusal |
| Agent disabled | Unavailable |
| Member revoked mid-turn | Stop new actions and disclosure, settle incurred usage |

No anonymous AI endpoint or Claude provider enters PolyNet.

---

# 7. Typed SDK

## 7.1 Package structure

Create a standalone package. This checkout currently has no `packages/` directory.

```text
packages/app-sdk/
  package.json
  tsconfig.json
  src/
    index.ts
    client.ts
    oauth.ts
    member.ts
    errors.ts
    worker.ts
    contracts.ts
  tests/
    client.test.ts
    oauth.test.ts
    worker.test.ts
    contracts.test.ts
  README.md
```

Proposed package name `@polynet/app-sdk`, subject to registry ownership verification.

- TypeScript, ESM and declaration files.
- Standard `fetch`, `URL`, `Headers` and Web Crypto.
- Compatible with Workers and Node 22.
- Zero mandatory runtime dependencies.
- Separate `/worker` export.
- No direct Convex imports in the distributed package.

Maintain a shared TypeScript contract source consumed by PolyNet HTTP validators and SDK types. Generate the public API reference and OpenAPI document from that contract.

## 7.2 Public signatures

```ts
type WriteOptions = {
  idempotencyKey: string
  signal?: AbortSignal
}

type PageOptions = {
  cursor?: string
  limit?: number
  signal?: AbortSignal
}

type AppConfig = {
  appId: string
  appSecret: string
  apiOrigin: string
  webOrigin?: string
  fetch?: typeof fetch
}

function createPolynetApp(config: AppConfig): PolynetApp

interface PolynetApp {
  oauth: {
    authorize(input: {
      redirectUri: string
      scopes?: MemberScope[]
      state: string
      codeChallenge: string
    }): URL

    exchange(input: {
      code: string
      redirectUri: string
      codeVerifier: string
    }): Promise<IdentityGrant | MemberGrant>

    revoke(memberToken: string): Promise<void>
  }

  member(memberToken: string): MemberClient
}
```

```ts
interface MemberClient {
  me(): Promise<Me>

  channels: {
    list(
      options?: PageOptions & {
        section?: "shared" | "private"
      }
    ): Promise<Page<Channel>>

    markRead(
      slug: string,
      throughAtMs: number | undefined,
      options: WriteOptions
    ): Promise<ReadAcknowledgement>
  }

  threads: {
    list(slug: string, options?: PageOptions): Promise<Page<Post>>
    get(id: string): Promise<Post>
    create(slug: string, text: string, options: WriteOptions): Promise<Post>
    replies(id: string, options?: PageOptions): Promise<Page<Reply>>
    reply(id: string, text: string, options: WriteOptions): Promise<Reply>
  }

  reactions: {
    set(input: ReactionInput, options: WriteOptions): Promise<ReactionResult>
  }

  courses: {
    list(options?: PageOptions): Promise<Page<Course>>
    get(id: string): Promise<Course>
    lessons(id: string, options?: PageOptions): Promise<Page<LessonSummary>>
    progress(id: string, options?: PageOptions): Promise<CourseProgress>
  }

  lessons: {
    get(id: string): Promise<Lesson>
    setDone(id: string, done: boolean, options: WriteOptions): Promise<LessonProgress>
  }

  pods: {
    list(options?: PageOptions): Promise<Page<Pod>>
    get(slug: string): Promise<Pod>
    requestJoin(slug: string, options: WriteOptions): Promise<PodRequest>
  }

  events: {
    list(options?: EventListOptions): Promise<Page<EventOccurrence>>
    get(id: string, startsAt: string): Promise<EventOccurrence>
    room(id: string, startsAt: string): Promise<RoomStatus>
    join(id: string, startsAt: string, options: WriteOptions): Promise<RoomJoin>
  }

  guide: {
    thread(options?: PageOptions): Promise<GuideThread>
    send(input: GuideInput, options: WriteOptions): Promise<GuideTurn>
    turn(id: string): Promise<GuideTurn>
    wait(id: string, options?: WaitOptions): Promise<GuideTurn>
    approvals(options?: PageOptions): Promise<Page<GuideApproval>>
    answer(id: string, answer: "yes" | "no", options: WriteOptions): Promise<GuideAnswer>
  }
}
```

`guide.wait()` stops on completion, failure, cancellation or a pending approval. It cannot approve automatically.

Use typed `PolynetError` carrying `status`, `code`, `requestId` and optional `retryAfterMs`. Retry safe reads with bounded backoff. Reuse supplied write keys across retries. Never silently initiate a second paid turn.

## 7.3 Worker session helper (Stateless AES-256-GCM Cookies)

```ts
import { createPolynetWorkerAuth } from "@polynet/app-sdk/worker"

const auth = createPolynetWorkerAuth({
  app,
  origin: "https://eoncity.io",
  callbackPath: "/api/auth/callback",
  sessionSecret: env.SESSION_SECRET,
  scopes: ["member:read", "member:write"],
})
```

```ts
interface WorkerAuth {
  login(request: Request): Promise<Response>
  callback(request: Request): Promise<Response>
  logout(request: Request): Promise<Response>
  session(request: Request): Promise<BrowserSession | null>
  requireMember(request: Request): Promise<{ session: BrowserSession; member: MemberClient }>
  requireCsrf(request: Request): Promise<BrowserSession>
}
```

Include:

- PKCE S256 generation (`client_id`, `code_challenge_method=S256`).
- 256-bit state and stateless AES-256-GCM sealed HttpOnly cookies (HKDF-derived subkeys, AAD bound to cookie name, appId, and origin; zero creator-side D1/KV session DB required).
- PolyNet `connectedAppMemberSessions` as the single revocation source of truth (`POST /apps/v1/oauth/revoke` with `{ token }`).
- Exact-origin checking and constant-time synchronizer CSRF tokens.
- Strict same-origin return-path validation.
- Redaction utilities and `private, no-store` responses.

## 7.4 Coding-agent kit

Add proposed guides under the existing [docs/product/guides directory](../../docs/product/guides).

```text
build-a-connected-member-app.md
connected-app-member-api.md
connected-app-worker-auth.md
connected-app-guide.md
```

Update [connect-your-app.md:251–265](../../docs/product/guides/connect-your-app.md:251) while retaining the identity-only integration.

Provide a complete minimal Worker example and this copyable coding-agent starting prompt:

> Build a creator-hosted community experience using `@polynet/app-sdk`. Keep PolyNet credentials exclusively server-side. Implement OAuth S256 login, an HttpOnly session cookie, CSRF protection and the typed member routes needed for this design. Use PolyNet for membership, discussion, learning progress, pods, events and the authenticated community Guide. Discover available objects through the SDK. Render only returned capabilities. Preserve pending approvals and require explicit user action. Never infer access from frontend state or send a member’s messages to a fallback AI provider. Include tests for signed-out, denied, revoked, expired and successful states.

Run `npm run generate:product-docs-index` and verify the generated documentation is discoverable.

---

# 8. Eon City integration

## 8.1 Actual site architecture

The active Worker is [design/intelligence/server/worker.mjs](eoncity-site/design/intelligence/server/worker.mjs:1), configured by the root [wrangler.jsonc](eoncity-site/wrangler.jsonc:1).

The active frontend is split between the waterfront conversation and the atlas.

| Source | Responsibility |
|---|---|
| [shore.ts:6–11](eoncity-site/design/intelligence/web/shore.ts:6) | Landmark navigation |
| [guide.ts:26–46](eoncity-site/design/intelligence/web/guide.ts:26) | Anonymous visitor requests |
| [conversation.ts:191–219](eoncity-site/design/intelligence/web/conversation.ts:191) | Conversation submission |
| [places.js:3–66](eoncity-site/public/city/places.js:3) | Five existing landmarks |
| [places.js:205](eoncity-site/public/city/places.js:205) | Passport |
| [eon.js:155–215](eoncity-site/public/city/eon.js:155) | Atlas rendering and routing |
| [src/worker.js:20–34](eoncity-site/src/worker.js:20) | Canonical redirects, videos and assets |

The current `EON_USAGE` D1 database stores anonymous aggregate usage. Keep that boundary intact.

## 8.2 Worker bindings

Add to the root configuration (no extra D1/KV session binding required):

| Binding | Storage |
|---|---|
| `POLYNET_APP_ID` | Worker variable |
| `POLYNET_API_ORIGIN` | Worker variable |
| `POLYNET_WEB_ORIGIN` | Worker variable (defaults to `https://www.polynet.ai`) |
| `POLYNET_APP_SECRET` | Encrypted Worker secret (`psk_...`) |
| `POLYNET_SESSION_SECRET` | Encrypted Worker secret (32+ chars for AES-256-GCM cookie sealing) |
| `EON_FORUM_CHANNEL_SLUG` | Optional Worker variable (defaults to first shared channel) |
| `EON_GARDENS_CHANNEL_SLUG` | Optional Worker variable |
| `EON_ACADEMY_COURSE_ID` | Optional Worker variable (defaults to all published courses) |

Register `https://eoncity.io/api/auth/callback` as the exact callback under the existing PolyNet app settings.

## 8.3 Sealed cookie session design

Stateless AES-256-GCM sealed HttpOnly cookies (HKDF-SHA256 key derivation + AAD binding cookie name, `appId`, and `origin`). PolyNet's `connectedAppMemberSessions` is the single revocation source of truth.

The browser holds:

```http
Set-Cookie: __Host-eon_polynet_session=v1.<iv>.<ciphertext>;
  Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800
```

A separate 10-minute HttpOnly `__Host-eon_polynet_tx` cookie binds PKCE `code_verifier`, `state`, and validated `return_to` across the OAuth round-trip and is immediately cleared on callback.

## 8.4 Worker routes

Process authentication and member routes in `worker.mjs` after canonical host validation and before the existing anonymous handler.

| Route | Behavior |
|---|---|
| `GET /api/auth/login?return_to=...` | Validate local destination, seal OAuth tx cookie, redirect to `/oauth/authorize` (`client_id`) |
| `GET /api/auth/callback` | Verify state, exchange code, seal session cookie, clear tx cookie, redirect |
| `GET /api/auth/session` | Verify live `/apps/v1/member/me`, return safe identity, tier/grants, and CSRF token |
| `POST /api/auth/logout` | Validate exact origin + CSRF, revoke remotely (`{ token }`), clear cookies |
| `GET /api/member/*` | Strict 14-route allowlisted PolyNet reads |
| `POST /api/member/*` | Exact-origin, CSRF, and `Idempotency-Key` validated allowlisted PolyNet writes |
| `GET /api/eon` | Preserve anonymous availability check |
| `POST /api/eon` | Preserve anonymous visitor AI only |
| `GET /api/videos` | Preserve existing feed |

Never implement `/api/member/*` as an arbitrary URL-forwarding proxy. Map each allowed method/path to its SDK function. Construct upstream headers from scratch.

If remote revocation fails, immediately disable the local session and retry the encrypted remote revocation from a scheduled cleanup process. Never restore the browser session.

A valid signed-in session must not submit private conversation data to `/api/eon`. Handle expired sessions with a sign-in prompt and require an explicit fresh visitor conversation before using anonymous AI again.

## 8.5 CSP and privacy

The current [worker.mjs:5,26–33](eoncity-site/design/intelligence/server/worker.mjs:5) applies security headers only to the homepage.

Extend equivalent protections to `/explore`, `/explore/`, `/about` and authenticated HTML surfaces.

```text
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data:;
connect-src 'self';
base-uri 'none';
frame-ancestors 'none';
form-action 'self';
object-src 'none'
```

Use same-origin image handling or initials for external avatars. Preserve `Referrer-Policy: no-referrer`.

The hosted room handoff opens a separate PolyNet page. No RealtimeKit domains need to enter Eon’s CSP.

Disable caching on authentication and member responses. Redact cookies, OAuth codes, state, credentials, conversation text and authorization headers from logs. Review Cloudflare request observability because OAuth callbacks contain query parameters.

## 8.6 Progressive landmark upgrade

The current site has **five** landmarks. Societies and Amphitheatre can be introduced inside existing landmarks without changing the map.

| Experience | Signed-out behavior | Signed-in upgrade |
|---|---|---|
| Forum | Existing question prompts and copy invitation | Live channel, threads, replies and reactions |
| Gardens | Existing stillness experience | Optional reflection channel and member responses |
| Academy | Existing invention lesson | Published courses and persistent completion |
| Workshop | Existing invention challenge | Share work to a configured channel, discover Societies and request pod admission |
| Observatory | Existing future dispatches | Upcoming events and Amphitheatre call admission |
| Passport | Local stamps and festival | Membership, tier, learning progress, societies and logout |
| Talk to Eon | Existing `/api/eon` visitor experience | Real authenticated PolyNet Guide with location context |

Use creator-side configuration for mappings:

```ts
const city = {
  channels: {
    forum: "forum",
    gardens: "gardens",
    workshop: "workshop",
  },
  academy: {
    courseId: null,
  },
}
```

These slugs are suggested configuration, not verified existing PolyNet community records. Discover and validate them through the SDK. Do not hardcode privileged community identifiers or automatically create missing rooms.

Keep local passport stamps and the Festival of Lights independent from authorization.

The existing map and offline workshop must remain usable when authentication, PolyNet or the network is unavailable.

---

# 9. Vertical execution slices

| Slice | Deliverable | Phase weight |
|---|---|---:|
| **1A** | Delegated identity, security foundation, SDK and first Eon login | 25% |
| **1B** | Forum, Gardens, Academy and progress | 25% |
| **1C** | Societies, events and participant call handoff | 20% |
| **1D** | Authenticated Guide, approval cards and complete integration | 30% |

Weights are planning estimates. Implementation has not started.

## 1A — Sign in and establish authority

- Add additive session schema, generations and revocation.
- Extend OAuth consent and preserve legacy exchange.
- Fix `community_app` channel authority inheritance.
- Establish app-scoped receipts and budgets.
- Publish `/me` in the typed SDK and initial coding-agent guide.
- Integrate Eon login, Passport identity and logout.
- Keep undistributed scopes unavailable until their slices ship.

**Acceptance:** an ordinary external creator can sign a member in, retrieve current access and log them out. A founder receives no delegated management privileges.

## 1B — Participate and learn

- Actor-aware channel and interaction reads/writes.
- Reactions and read cursors.
- Published courses, lessons and own progress.
- Pagination and safe DTO projections.
- Ship matching SDK methods, examples and guides.
- Upgrade Forum, Gardens and Academy.

**Acceptance:** a member can participate and finish a lesson from Eon City, with the same records visible in Studio.

## 1C — Join groups and events

- Listed and granted pod projections.
- Request admission and waitlist behavior.
- Event recurrence, cancellation and pod filtering.
- Participant-only, first-party room handoff.
- Workshop Societies and Observatory Amphitheatre.

**Acceptance:** a member can request a society seat and join an eligible call without receiving manager or host privileges.

## 1D — Real Guide

- App-scoped conversation projection.
- Delegated DO dispatch and runtime authentication.
- Member-only Guide tool ceiling and location context.
- Existing funding and usage settlement.
- Scoped approval cards and durable resume.
- Eon signed-in conversation routing.
- Complete published SDK, external quickstart and coding-agent kit.

**Acceptance:** an external creator can reproduce the complete Eon integration using only published documentation and SDK functionality.

Each slice must be independently safe to push directly to `main`, following the existing Convex → agent Worker → web Worker deployment order. Gate new behavior until every required deployed component supports it.

---

# 10. Verification matrix

Use real Vitest behavioral tests with the existing domain fixtures and Worker test harnesses.

| Proposed test file | Required behavioral cases |
|---|---|
| `convex/connectedApps.test.ts` | Legacy exchange unchanged, S256, wrong verifier, code replay, concurrent redemption, removed callback, invalid scopes, consent narrowing |
| `convex/connectedAppMemberSessions.test.ts` | Hash-only storage, expiry, revoked token, wrong secret, wrong app, cross-community use, logout, secret rotation, archive/restore, block/unblock, leave/rejoin |
| `convex/connectedAppMemberAccess.test.ts` | Owner without membership, owner with seat, admin, moderator, ordinary member, duplicate membership denial, entitlement lapse |
| `convex/communityChannelAccess.test.ts` | Delegated founder cannot read ungranted restricted channel, publish manager-only content, moderate, or inherit forged manager bit |
| `convex/httpConnectedAppMembers.test.ts` | Header requirements, no browser CORS, strict schemas, hidden object 404, safe error normalization, pagination tampering |
| `convex/polynetCanonicalReceipts.test.ts` | App-isolated keys, same-key replay, changed payload conflict, concurrent execution, abandoned lease, stale completion refusal |
| `convex/accessBudgets.test.ts` | Read enforcement, shared per-user ceiling, per-channel posting, multi-budget atomicity, retry accounting, bounded counters |
| `convex/connectedAppDiscussions.test.ts` | Root and reply creation, blocked activity, cross-channel reply, unauthorized reactions, own reaction state, monotonic read cursor, old replay after newer change |
| `convex/connectedAppLearning.test.ts` | Draft course and lesson denial, founder draft denial, cross-community lesson, mark/unmark, own-only progress, projection consistency |
| `convex/connectedAppPods.test.ts` | Listed outsider summary, hidden pod denial, valid seat, stale activation sequence, plan removal, paid-pod rejection, waitlist, duplicate request |
| `convex/connectedAppEvents.test.ts` | Recurrence, simultaneous occurrences, cancellation, hidden pod event, ongoing events, forged occurrence |
| `convex/communityCallRooms.test.ts` | Participant-only preset, host window denied, room capacity, monthly limit, one-time handoff, wrong user, revoke during handoff, no provider credentials in API |
| `convex/connectedAppGuide.test.ts` | App-specific history, Studio privacy, app-to-app separation, founder member ceiling, forged surface references, free-plan refusal, allowance exhaustion |
| `convex/httpAgentDoBridge.test.ts` | Invalid dispatch ticket, replay, mismatched actor, wrong thread/run, revoked session at tool time, settlement after revocation |
| `convex/communityGuideQuestions.test.ts` | Unapproved action refusal, mismatched app/card, altered payload, denied `always`, expired card, concurrent yes/no, exact approved action once |
| `workers/polynet-agent` tests | Delegated DO routing isolation, duplicate dispatch, parked restart, approval resume, no duplicate inference or settlement |
| `packages/app-sdk` tests | Contract parity, key preservation, redacted failures, safe retry, PKCE, OAuth browser binding, CSRF and cookie flags |
| Eon Worker and browser tests | Anonymous flow preserved, login redirect, replay, logout, expired session, no secret exposure, no signed-in fallback to visitor AI, all five landmarks and offline experience |

## Release requirements

Run the standard PolyNet checks, including:

```sh
npx tsc -p convex/tsconfig.json --noEmit
npm run check:web-typecheck
npm --prefix workers/polynet-agent run typecheck
npm run test:unit
npm --prefix workers/polynet-agent test
npm run check:no-orphan-modules
npm run check:no-uncalled-functions
npm run check:single-inference-provider
npm run check:invariants
npm run build
npm run check:web-bundle-budget
```

Also run the affected edge Worker typechecks, SDK packaging and consumer tests, dependency security checks, and the relevant browser/release gate.

Every new Convex module must have a genuine product import. Every new internal query, mutation and action must have a real registered caller in the same slice. Wire the session cleanup and Guide dispatch jobs through their actual scheduler paths.

Do not add proof exceptions to make unfinished API functions pass.

For Eon City, run its existing build and verification commands:

```sh
node tools/build.mjs
node tools/worker-check.mjs
node --test design/intelligence/tests/*.test.mjs
node tools/smoke.cjs
```

Include a separate production verification checklist for deployed revisions, OAuth registration, Worker bindings, real owned-member access, actual call admission, Guide funding receipts and signed-out regression behavior.

---

# 11. Explicit boundaries

| Capability | Decision |
|---|---|
| Creator-hosted frontend | **KEEP** |
| Public delegated member API | **BUILD Phase 1** |
| Typed SDK and coding-agent guide | **BUILD Phase 1** |
| Existing community Guide | **REUSE Phase 1** |
| Anonymous Eon visitor AI | **KEEP in Eon City** |
| PolyNet anonymous inference | **EXCLUDE** |
| Eon-specific privileged routes | **EXCLUDE** |
| `polynet.page` hosting | **RETIRED** |
| Arbitrary custom collections and resolutions | **Phase 2** |
| Distribution Engineer collaboration and editorial export | **Phase 3** |

**The highest-priority engineering decision is to enforce delegated authority at every domain boundary before exposing the public surface.** The existing high-level lens is a good foundation, but several downstream implementations currently restore privileges from stored human roles.

The second is to protect private Guide history and approval integrity across creator-operated servers. Those two decisions determine whether this becomes a genuinely general, safe public platform.
