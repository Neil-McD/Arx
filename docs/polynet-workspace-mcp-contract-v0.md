# Official Polynet MCP contract v1

Status: staging contract. The historical filename remains stable while the
wire contract moved from the retired workspace-specific tools to the
Polynet repository: three reading tools plus one named tool per action.

## First principle

The official Polynet MCP is a provider surface: an external agent harness can
operate the Polynet platform under the authenticated user's current
community authority. Everyone signed in can use it, in the lens of their role
in each community: member, moderator (join review, removing posts) or builder
(owners and admins). See [community-lens-contract-v1.md](community-lens-contract-v1.md).

Polynet does not consume, connect, mount, proxy, or execute third-party MCP
servers. The official provider is a one-way boundary over Polynet-owned data
and capabilities.

The MCP transport is not a second platform implementation. The community
agent (Agent page, @mentions, a site's `/ask`), community sites and external MCP
all project the same tool definitions and execute through the same canonical
executor and domain owners.

## Tool Surface

`tools/list` advertises the three reading tools and then the named action
tools this person can use somewhere (`shared/actionTools.ts`, one per action:
`polynet_post`, `polynet_create_event`, `polynet_set_member_role` and so on),
each with its own description, input schema and labels (`destructiveHint`
for anything that emails members, replaces or removes what others see, or
decides who is in).

1. `polynet_list`
2. `polynet_read`
3. `polynet_search`
4. the named action tools for the person's highest role

`tools/call` runs only those (Nov 19). The generic `polynet_write` and
`polynet_call` are internal: each named tool is translated into one of them
for the canonical executor, but an outside AI can't call them by name
("Tool not found."). Arguments are checked against the tool's published
input schema before anything runs (`shared/toolArgumentCheck.ts`): an
unknown, missing or wrong field answers `invalid_tool_args` with each
problem as `where: what`, never dropped silently.

Polynet asks for its own Yes only for what takes something from other people
that can't be given back, or changes who holds power or what every member (or
the guide) is told (shared/operationCatalog.ts; Nov 19): changing a role,
removing or banning members, removing other people's posts, publishing the
handbook, changing the guide's instructions, opening the community to
everyone, and deleting a published course or lesson
(`polynet_delete_published`). Publishing and unpublishing a course
(`polynet_publish_course`) happen at once when the person says so, because
either can be undone (Jan 1 2027). Courses are built in
draft: a person's own AI gets one tool per job (`polynet_create_course`,
`polynet_add_lesson`, `polynet_edit_lesson`, `polynet_edit_course`,
`polynet_order_lessons`, `polynet_order_courses`, `polynet_delete_draft`),
because OpenAI's plugin review requires every operation to be its own tool;
the guide keeps the one-batch `polynet_change_courses`. Each job runs through
the same batch path with the same checks, and carries a one-line summary. A
lesson's video is its `url` (`video` on `polynet_add_lesson` and
`polynet_edit_lesson`; empty removes it): the server accepts only a link the
lesson can play (YouTube, Loom, Vimeo, Wistia) and refuses anything else with
`lesson_video_unplayable`, through every door (docs/specs/lesson-video-v0.md). Everything else is the AI app's own call, by its approval settings
and each tool's labels; a person's own posts, replies, direct-message replies
and deleting their own posts included. This is asked by Polynet itself, not
trusted to the AI app. The tool
answers `waiting_for_person` with `approve_in_polynet` (the community's Home);
the person sees a Yes/No card there naming the app that asked ("Claude
asks: ..."), the same queue the guide uses (convex/communityGuideQuestions.ts).
On Yes the saved request runs once, as that AI's (`external_mcp`), with every
check made again. The same call with the same `idempotency_key` then answers
what happened (`done`, `declined_by_person`, `failed_after_yes`) and never runs
twice. At most 10 such requests wait per person and community
(`approvals_waiting`). The app's name comes from the token's OAuth client
(`shared/mcpAccessToken.ts`, `aiAppNameFromClaims`); it is a label only.
Money is never offered to an AI.

A post's stored retry key is the person's own
(`polynet:<principal>:<userId>:<key>`): two people's AIs sending the same
words, or the same `idempotency_key`, make two posts; one person's retry
replays.

The reading tools mean:

- `polynet_list`: enumerate one authorized directory.
- `polynet_read`: read one exact path returned by the repository.
- `polynet_search`: search one authorized subtree and return paths for
  follow-up reads. On `channels/` it searches every post and reply the caller
  can read across all history (full-text, whole words with stemming), with
  optional `author` (handle), `from`/`to` (dates), `kind` (`post`/`reply`) and
  `sort` (`relevant`/`newest`). Each hit is re-checked against its post before
  it is returned; an empty result carries a `hint` on how to search again.

Internally, `polynet_write` creates, appends, updates or deletes a naturally
writable repository object with an idempotency key, and `polynet_call`
invokes one versioned operation from the selected community's
`capabilities/` directory.

The shared schema source is
[`shared/polynetCanonicalToolContract.ts`](../shared/polynetCanonicalToolContract.ts).
MCP is a direct projection of that source through
[`shared/polynetMcp.ts`](../shared/polynetMcp.ts).

## Repository

External MCP begins at:

```text
/
├── communities/
├── users/
└── messages/         # a person's own AI, or the guide in their private talk: their direct messages
    └── <conversation>/   # list its messages; append a reply. Never starts one.
```

An authorized community is mounted at:

```text
/communities/<slug>/
├── community.md
├── rules.md          # rules for AIs: Polynet's, then the host's house rules
├── members/
├── resources/
├── channels/
│   ├── general/
│   └── <custom-channel-slug>/
├── memory/           # the guide's notes: the agent and owner/admin only
├── capabilities/
└── builder/          # owner/admin only
    └── resources/
```

The community-owned agent is mounted to exactly one
`/communities/<slug>/` root by the server. It cannot list the global root,
switch communities, or access `builder/`.

Paths are selectors, never authority. A client begins at a directory and
follows returned paths. It does not invent internal ids or pass trusted user,
community, role, entitlement, or permission decisions.

`channels/` enumerates the community's active readable `communityChannels`
rows in canonical order. Each returned `channels/<slug>/` path resolves that
exact canonical row; it is not an alias for an unscoped chat feed. Directory
and search results include the row's channel id and slug, and all reads and
writes revalidate that the selected interaction belongs to it. A duplicate or
malformed General identity fails closed. During the bounded rolling migration
only, General may preserve the legacy null-channel read lane; custom channels
never inherit that compatibility. Private Agent-page conversation history is
outside the channel repository.

## Authority

Auth proves user identity only. The server revalidates community access on
every call and derives authority from current canonical community state.

There are two human authority lanes:

- `builder`: the authenticated human is the community owner or admin and
  currently has resource-management authority.
- `member`: every other currently entitled community relation, including
  moderators and members.

Both lanes come through the MCP: everyone signed in may use it, in the lens
of their role (see First principle). The same executor serves the community
agent acting for a member and a community's site.

What a person's own AI may do in a minute and in a day is limited, reads
included ([specs/agent-access-v0.md](specs/agent-access-v0.md)). A call over
a limit answers `rate_limited` with `retry_after_ms`.

On connecting, the server tells the AI to read `rules.md` in a community
before writing there. What it writes is checked whatever it was told (length,
links, mentions, repeated words: `ai_post_too_long`, `ai_post_too_many_links`,
`ai_post_mentions_everyone`, `ai_post_too_many_mentions`, `ai_post_duplicate`)
and marked "via AI" for everyone.

Both lanes can list, read, and search the member repository. Both can write
participation to an exact returned `channels/<slug>/` path. Only the builder lane
can see `builder/` and send resource changesets there. A changeset is
checked and applied as it is sent, all or nothing, for the guide and a
builder's own AI alike; nothing waits for a second step. Agents build in
draft: a changeset may not publish or unpublish a course, or delete a course
or lesson that is in a published course. Those are their own tools, and a
changeset that tries one is refused whole with a sentence naming the tool. Builder capabilities are advertised individually under
the mutation model below.

The community-owned agent always uses the member lane, even when its
operational sponsor is an owner or admin. It publishes with community-agent
attribution, not as the sponsor and never as a builder.

Failures are intentionally non-enumerating. An inaccessible community or
builder path appears not found; server state never trusts a client-claimed
lane.

### Pending admission queue

Builder list/read exposes `builder/join-requests/` and its returned `<request-id>.md`
paths. Every page and exact read rechecks current owner/admin manager authority.
The queue includes only canonical pending requests: request reference, public
applicant reference, status and timestamps. It excludes emails and free-text
messages. Default page size is 20 (2–50); opaque continuation cursors are scoped
to actor, community and pending query and confer no authority. Cancelled or
otherwise decided requests are unavailable on exact read. The directory is
read-only, non-searchable, and absent from member and community-agent projections.
Existing first-party moderator review remains unchanged. The separate free
approval capability below does not make the queue writable.

## Mutation model

`polynet_write` writes only through canonical domain owners:

- `channels/<slug>/`: create a post or append a reply in that exact channel.
- `builder/resources/`: a bounded changeset (up to 25 changes, all or
  nothing): `create_module` (always a draft), `edit_module` (name and
  description; a changed `module_status` is refused),
  `create_page`, `edit_page` (with `lesson_links`: links only; a lesson's
  files are added and removed by a person in the app, are left as they are,
  and count toward the lesson's 12 resources), `move_resource`,
  `reorder_pages` (every lesson of a course, in order), `reorder_modules`
  (every course, in order), `delete_page` and `delete_category` (drafts
  only: a lesson in a draft course, an empty draft course). The answer has
  `result.applied: true`. In a published course, an edit or a new lesson with
  content shows to members at once. The answer's `result.result.lessons`
  gives each lesson made or changed with `members_can_see`; listing and
  reading `builder/resources/` give every course and lesson the same field,
  from the rule members are shown by (`shared/communityResourceVisibility.ts`).
  A lesson's own stored status is not shown there: it is not what decides.

`polynet_call` accepts only an exact operation and version returned by
`capabilities/`. Current operations are:

- member: `community.memory.record_outcome`
- human participation (not the autonomous community agent):
  `community.interaction.react`, `community.channel.mark_read`
- a member's own site only (`community_app`): `community.presence.heartbeat`,
  `community.typing.set`
- human builder through external MCP only: `community.site.deploy` (see
  [archive/community-site-rails-v0.md](archive/community-site-rails-v0.md))
- a member's own tools (`external_mcp` / `community_app`):
  `community.lesson.set_done` (`ref`, `done`); lessons read for the member
  carry `done: true` once marked. A member's AI reads only their own
  progress; a builder's read of a course in `builder/resources/` carries
  `progress` (who has started it and how far each is, at most 200 people).
- human self (`community_agent_for_member` / `external_mcp` / `community_app`):
  `community.form.submit`, version 1. Forms are being removed with member
  workflows ([system-map.md](system-map.md), area 9).
  Discover pending assignments at `/communities/<slug>/members/me/forms/` (12 per
  indexed page; actor/community/visit-scoped cursors). Read the exact returned
  `<request-id>.json` for immutable questions/version, answers and revision.
  These paths are private, non-searchable and read-only. Submitted exact reads
  remain available after progress completion under the same current membership
  activation; cancelled or unverifiable requests are unavailable.
  Call the exact capability target with `form_request_ref` (`form-request:<id>`),
  `form_version_ref` (`form-version:<id>`), `expected_revision` and typed `answers`.
  The adapter caps serialized answers and the complete exact document at 24,000
  characters, including JSON escaping, and rejects `form_payload_too_large`
  before mutation rather than truncating questions or accepted read-back.
  Existing pinned-version required/choice validation and text limits apply.
  Submission freezes answers and schedules the existing reconciler; its
  acknowledgment says submitted, never completed. Canonical context and linked
  transition evidence establish subsequent progress. No draft, authoring,
  human-approval, actor selector or advancement override is exposed.
  The autonomous community agent (`community_agent`) cannot discover or execute it.
  Reservation, answer freeze, scheduling and receipt completion share one
  transaction. Exact replay after progress moves returns the original receipt;
  changed payload conflicts and a new key cannot resubmit frozen answers.
  Current access/funding and the exact membership activation are rechecked before
  historical replay. External submission means authorized on behalf of the member,
  not unaided human authorship.

Decisions (`community.workflow.approve_milestone` for builders;
`community.admission.approve`, `community.admission.deny` and
`community.interaction.remove` for the moderator lens: owners, admins and
moderators) are discoverable and executable only through the official external
MCP (`external_mcp`), where the person operates the harness directly. Admission
takes a selection of up to 50 items, each decided on its own with its own
receipt. `community.interaction.remove` removes nothing for an AI: a removed
post can't be brought back, so it answers `person_only` with where a person
removes it through a person's own AI (as do removing or banning a member and
opening a closed community); the guide in a private talk removes posts and
members, and bans, only after the person's yes, every time. The native community agent cannot discover
or execute them, even on an owner's Agent page: it reads member-authored evidence and has no per-call human
confirmation, so a prompt in that evidence must not be able to grant access or
advance a member. Mutation validators also reject any other principal.

- human builder (current owner/admin): `community.workflow.approve_milestone`,
  version 1. Read the private member dossier's `workflow.approval` observation;
  input is exactly `membership_ref` (`membership:<id>`),
  `expected_activation_sequence` and `review_ref` (`workflow-approval:v1:<sha256>`).
  The reference binds current workflow/revision, activation, stage visit/sequence,
  configuration and exact verified action/form evidence. Only a complete bounded
  evidence projection for a human-approval stage with at least one action offers
  a reference. Ineligible, incomplete, truncated or oversized evidence offers none.
  Current manager and target access/funding, canonical membership and activation
  are checked before completed-receipt replay. New execution recomputes the
  observation; transition, approval attribution, existing visit cleanup/scheduling
  and receipt completion commit together. Same-envelope retries return the
  historical approved acknowledgment without moving the member twice; changed
  payload conflicts and a new key cannot reuse a stale observation.
  Member self and community-agent projections do not expose the approval
  observation/capability. There is no force-move flag, AI goal
  verdict, actor selector, bulk decision or external authoring. First-party approval
  compatibility, including its separate zero-action policy, remains unchanged.
  An external approval acts on behalf of the authenticated founder; it does not
  assert unaided human authorship or an AI-verified business outcome.

- human builder (current owner/admin): `community.admission.approve`, version 1.
  Target its exact capability document. Input is `request_ref`,
  `expected_created_at`, and `expected_updated_at` copied from the current pending
  request. Only approval-gated communities and applicants with no existing
  membership/subscription qualify. This creates ordinary free member access using
  existing activation, audit, workflow and best-effort access-email owners. Paid
  access, prior membership restoration, role changes, denial and bulk decisions
  are excluded. Members, moderators and community agents cannot invoke it.

- human builder (current owner/admin): `community.admission.deny`, version 1.
  Uses the same exact pending request reference and observed timestamps as
  approval, with the same narrow fresh/free eligibility and authority lane.
  Atomically records denial, a seven-day server-clock reapplication deadline,
  attempt-specific critical audit and completed receipt. It grants no access
  and triggers no activation, email or workflow. Replays return the historical
  decision without extending cooldown or denying a later application.
  Applicant status and reapplication use the existing authenticated public
  access projection and join operation, not new MCP commands. Before expiry,
  join is denied and cancellation preserves the denied row. At or after expiry,
  an explicit join reopens the same ID with new creation/update observations.
  Old observations cannot approve or deny this new attempt. First-party ID-only
  decision RPC compatibility remains separate from this attempt-bound contract.

Memory consumption and observed outcomes remain separate states. Memory search
creates a receipt with returned nodes; exact `polynet_read` creates its own receipt
with the returned node also marked injected. Use that exact-read `retrieval_id`
for `community.memory.record_outcome`. This marker proves content was returned
to the client, not that a model used it or that advice produced a real outcome.
The owner validates current community access and receipt actor, community,
surface, version and injected-node membership. Identical reports for the same
receipt/node deduplicate; changed status or notes conflict, including under a
new operation key. A new consumption receipt is a distinct episode.

An explicit domain refusal or malformed acknowledgment is a canonical error,
not a completed success. The adapter requires a successful outcome identity
before completing its operation receipt. Historical cached nested refusals are
also returned as errors without rewriting the audit row. Outcome effects and
canonical receipt completion remain separately retry safe through the existing
owner; an uncertain receipt completion may recover its one committed outcome.
An observed outcome creates one pending `attach_outcome` request and marks
metabolism pending; it does not directly promote or validate accepted memory.

A builder resource changeset has no approval step. The course's Published
switch, pressed by a person in the app, is what decides whether members see
the work ([specs/agent-access-v0.md](specs/agent-access-v0.md), "Builder
parity"). There is no agent capability to publish.

Unknown, undiscoverable, wrong-version, cross-community, and unauthorized
operations fail closed.

Every mutating call requires `idempotency_key`. The server reserves the key
against a deterministic normalized request fingerprint before the domain
effect, rejects reuse with a different request, and persists the completed
result. A same-request retry returns the original result with
`deduped: true`. Domain mutations are independently retry safe so a process
failure between the domain effect and receipt completion can be recovered.
Fresh admission decisions instead reserve, apply their domain effects and complete
their receipt in one domain transaction. Current manager authority is checked
before both new decisions and receipt replay. A lost response replays the historical decision;
it does not assert present entitlement or email delivery and cannot restore
access after leave/revocation. Stale or reopened applications require a new
observed request and cannot be approved with an older timestamp pair.

The MCP contract exposes real active channels only. It does not create an All
channel or duplicate interaction data. A broad status request lists the bounded
channel inventory and follows the returned directories; the product cap of ten
active channels bounds that fanout.

## Remote MCP Auth Model

`/runtime/mcp` is an OAuth-protected remote MCP resource server.

Public protocol methods:

```text
notifications/*
ping
```

Protected protocol methods:

```text
initialize
tools/list
tools/call
```

`initialize`, `tools/list`, and `tools/call` require authentication.
Unauthenticated requests return `401` with:

```text
WWW-Authenticate: Bearer error="invalid_token", resource_metadata="..."
```

Supported protocol versions are `2025-11-25`, `2025-06-18`, and `2025-03-26`.
The older versions are transport compatibility only; all receive the same
five-tool product contract.

The protected resource document at
`/.well-known/oauth-protected-resource`, and the same document at the
path-suffixed address `/.well-known/oauth-protected-resource/runtime/mcp`
(RFC 9728's form, which some AI apps check first), returns:

```text
resource: <canonical public URL ending in /runtime/mcp>
authorization_servers: [<upstream OAuth issuer>]
bearer_methods_supported: ["header"]
```

`ARX_MCP_RESOURCE_URL` is the canonical resource indicator. WorkOS/AuthKit
must issue audience-bound access tokens for that same URL
(`ARX_MCP_AUTH_JWT_AUDIENCE`).

Those tokens work at `/runtime/mcp` and nowhere else (Nov 19). The MCP
audience is not a Convex sign-in provider (`convex/auth.config.ts`), so every
public Convex function refuses an AI app's token. `/runtime/mcp` checks the
token itself (`shared/mcpAccessToken.ts`, called from `requireMcpActor` in
`convex/http.ts`): signed by a key from the issuer's JWKS, with the configured
algorithm only, issuer `ARX_AUTH_JWT_ISSUER`, `aud` including
`ARX_MCP_AUTH_JWT_AUDIENCE`, and `exp`/`nbf` in date. Anything else gets 401
(MCP's normal "authorize" answer); a Studio browser token, which carries no
`aud`, can never act as an AI client's key. Unconfigured, the route fails
closed. After the door, the person is the one the door verified: server-side
reads take them explicitly (`verifiedAtDoor`, trusted-actor lookups), since
there is no Convex session identity behind an MCP request.

`/.well-known/oauth-authorization-server` passes on the upstream
authorization server's own live metadata (Nov 27): Convex reads
`<ARX_AUTH_JWT_ISSUER>/.well-known/oauth-authorization-server` with a 2.5s
timeout, keeps it for ten minutes, and serves it unchanged only if it is a
plain object for the same issuer with `authorization_endpoint` and
`token_endpoint` (`shared/mcpAuthServerMetadata.ts`). Everything in it then
comes from WorkOS/AuthKit as published, including `registration_endpoint` and
`client_id_metadata_document_supported` (CIMD), whatever
`ARX_AUTH_REGISTRATION_URL` says. If the live metadata can't be read or
doesn't match, the route falls back to Polynet's own compatibility projection
of the configured upstream server, which advertises `registration_endpoint`
only when `ARX_AUTH_REGISTRATION_URL` is explicitly configured; that
fallback never invents a registration URL.

The public web origin routes these paths to the Convex HTTP runtime before the
SPA fallback:

```text
/runtime/mcp
/.well-known/oauth-protected-resource
/.well-known/oauth-protected-resource/runtime/mcp
/.well-known/oauth-authorization-server
```

### Public proxy transport boundary

The public MCP proxy terminates inbound HTTP framing. Once it has consumed a
request body, it constructs a new upstream request using an explicit allowlist
of MCP application headers. Connection-specific headers such as
`Transfer-Encoding`, `Expect`, `Content-Length`, `Connection`, `TE`, `Trailer`,
and `Upgrade` never cross into the new request. Headers named by `Connection`
are also removed. The upstream HTTP client owns the new body framing.
Only `OPTIONS` requests may additionally forward
`Access-Control-Request-Method` and `Access-Control-Request-Headers`. This
preserves browser negotiation without authorizing the origin or weakening the
trusted runtime's `ARX_ALLOWED_MCP_ORIGINS` validation.

Transport compatibility is part of release acceptance. Normal, HTTP/1.1
chunked, and `Expect: 100-continue` initialize requests must all reach the
trusted runtime and produce the same OAuth challenge when unauthenticated. A
proxy `502` is never an acceptable substitute for an authorization response.

Every proxy failure returns a server-generated correlation ID and records only
sanitized failure classification. Authorization credentials, cookies, API
keys, and MCP request content must never appear in proxy diagnostics.

A transport failure does not prove whether a mutation committed. Clients must
reuse the same `idempotency_key` when retrying a mutating tool call, then use
the canonical receipt and readback to distinguish a replayed success from a
new effect.

## Registry listing

Polynet is listed in the official MCP Registry as `ai.polynet/polynet`
(published 2026-11-27; `server.json` at the repo root is the listed record).
Ownership of `polynet.ai` is proven by a DNS TXT record on the apex,
`v=MCPv1; k=ed25519; p=<public key>`, because the apex redirects to `www` and
the registry's HTTP check does not follow redirects. The matching private key
lives only on Neil's Mac (`~/.config/polynet/mcp-registry-key.pem`), never in
the repo. To update the listing: bump `version` in `server.json`, then
`mcp-publisher login dns --domain polynet.ai --private-key <hex>` and
`mcp-publisher publish`.

## OAuth continuity

The intended experience is:

```text
copy the Polynet setup packet
  -> add one remote MCP server to the harness
  -> complete OAuth once
  -> reuse refresh-capable credentials across chats and restarts
```

The harness owns its local OAuth callback and credential store. Polynet does
not ask members to paste bearer tokens. Reauthentication is expected after
logout, revocation, refresh-token expiry, account switch, a new
device/profile, or lost local credentials.

Production uses `https://www.polynet.ai/runtime/mcp` and the local alias
`polynet`. Staging uses `https://polynet-staging.vercel.app/runtime/mcp` and
the local alias `polynet-staging`. Setup packets must never cross those
environments.

## Verification

Deterministic:

```bash
npm run check:polynet-workspace-mcp-proof
npm run check:polynet-workspace-mcp-auth-proof
npx vitest run convex/polynetCanonicalExecutor.test.ts
```

Live staging:

```bash
npm run preflight:polynet-workspace-mcp-release -- \
  --dev \
  --url=https://polynet-staging.vercel.app/runtime/mcp \
  --require-live-ready

POLYNET_MCP_URL=https://polynet-staging.vercel.app/runtime/mcp \
POLYNET_MCP_BEARER_TOKEN=<staging-token> \
POLYNET_MCP_CONTROL_BEARER_TOKEN=<different-staging-control-token> \
POLYNET_MCP_COMMUNITY_SLUG=<accessible-community> \
POLYNET_MCP_DENIED_COMMUNITY_SLUG=<real-inaccessible-community> \
POLYNET_MCP_EXPECT_AUTHORITY_LANE=<member-or-builder> \
POLYNET_MCP_ACCEPTANCE_RUN_ID=<exact-candidate-git-sha> \
npm run smoke:polynet-workspace-mcp-acceptance
```

Acceptance is deliberately fail closed:

- the selected community is explicit and is never replaced with another
  accessible community;
- the expected authority lane must match the server-derived lane;
- the denied slug must identify a real community that a separate control
  identity successfully opens during the same acceptance run, while the actor
  under test cannot open it;
- inaccessible-community and member builder-path/write/call attempts must
  return their exact non-enumerating denial codes; and
- the retired `ai-feed/` path must be absent from projection and reject list,
  read, and write attempts as `semantic_not_found`; and
- the run id is the exact candidate Git SHA, producing stable idempotency keys
  instead of timestamp-created staging residue.

Acceptance proves OAuth discovery, exact five-tool discovery, repository
navigation, current authority, search/read, real chat write/read/replay,
retired AI Feed absence, inaccessible-community denial, and—when the actor has
builder authority—a changeset that makes one draft course, plus an expected
`operation_not_found` response to an agent approve, reject or apply call.
The draft course stays a draft; delete it in the app after the run. Run it with a
builder identity, or a member identity for a member-lane run. Preserve a separate successful control read of the
denied community so the certificate proves isolation from a real object rather
than only missing-path behavior.
