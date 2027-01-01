# PolyNet for Mac Inbox API v1

One Inbox per Polynet account, read and answered inside the Mac app. This is a
first-party API for the client `polynet-mac-inbox` only. It is not a connected
app and has no community grant. The server checks the personal approval on every request.
A first message also names a community sign-in, which is checked separately.

Code: `convex/macInbox.ts`, `convex/httpMacInbox.ts`,
`workers/polynet-edge/src/macInboxProxy.ts`, `shared/macInbox.ts`,
`WebMacInboxAuthorizePage`. Tests: `convex/macInbox.test.ts`,
`convex/connectedAppMemberDirectory.test.ts`, `scripts/mac_inbox_web.test.ts` and `scripts/mac_inbox_browser_proof.mjs`.

## Approval

`GET /oauth/authorize` with exactly these parameters, each once:
`response_type=code`, `client_id=polynet-mac-inbox`,
`redirect_uri=http://127.0.0.1:47615/connected`, `code_challenge` (43
base64url characters), `code_challenge_method=S256`, `state` (32 base64url
characters), `scope=inbox`, `access_type=offline`, `prompt=consent`. One
more, `start=1`, is optional and asks to send first messages too. Anything
else shows an error page and never redirects.

The page names the signed-in person and always asks. They choose 30 days or
four hours. It returns `?code=…&state=…` or `?error=access_denied&state=…`. A
code works once, for five minutes. Approval needs a verified email and a
finished account setup, and so does every later request.

With `start=1` the page also says this Mac can send the first message as the
person to members they are allowed to message. There is no extra checkbox. Only
that approval's token responses, renewals included, carry `can_start: true`.
An approval without it replies only, and never gains it.

## Requests

Everything is under `/apps/v1/inbox`, through `www.polynet.ai`. Every request
carries `Origin: http://127.0.0.1:47615`. There is no CORS, preflight or
redirect. Convex refuses requests that did not come through the edge. POST
bodies are JSON with exactly the listed fields and up to 32,000 UTF-16 units. Unknown or repeated query
parameters are refused. Authenticated requests carry
`Authorization: Bearer pinb_…`, and authenticated POSTs an `Idempotency-Key`
(1 to 128 ASCII letters, digits, dashes or underscores).

| Request | Success |
|---|---|
| `POST /token` with `grant_type=authorization_code`, `client_id`, `redirect_uri`, `code`, `code_verifier` | `token_type`, `scope`, `access_token`, `expires_in`, `user {id, name}`, `approval_id`, `can_start: true` where approved, and for 30 days `refresh_token`, `refresh_expires_in` |
| `POST /token` with `grant_type=refresh_token`, `client_id`, `refresh_token` | The same. `user.id` and `approval_id` do not change. `refresh_expires_in` is the time left |
| `POST /revoke` with `client_id`, `token` | `{ok: true}`, also for an unknown token |
| `POST /match` with `client_id`, `user_id` | `{matches}` |
| `POST /contact` with `directory_id`, `member_id`, `user_id` | `{conversation_id}`, null when there is none |
| `POST /start` with `directory_id`, `member_id`, `user_id`, `approval_id`, `text`, `client_message_id` | 201 `{conversation_id, message}`, the message as for a reply |
| `GET /conversations?limit=40` | `{items: [{id, name, last_seq, read_seq, muted, blocked, last_at_ms, preview, mine}], next_cursor}`. Limit 1 to 50. Pass the returned `next_cursor` as `cursor` on subsequent pages |
| `GET /conversations/{id}/messages?limit=50` and `before_seq` or `after_seq` | `{items: [{id, seq, mine, text, at_ms, via_ai, has_files, client_message_id?}], more}`, oldest first. Limit 1 to 100 |
| `POST /conversations/{id}/read` with `through_seq` | `{read_seq}` |
| `POST /conversations/{id}/reply` with `text`, `approval_id`, `client_message_id` | 201 `{message}` |

**Renewal.** An access token lasts four hours and can be renewed in its last
hour; earlier is 429 `too_early` with `Retry-After`. The 30-day deadline is
fixed at approval. Renewing with a spent refresh token ends that sign-in. A
replaced access token answers `expired`.

**Replies.** `Idempotency-Key` equals `client_message_id`, and both IDs are
lowercase UUID v4. Surrounding whitespace is removed, as on the web; more than
4,000 UTF-16 units is refused, never cut. In order: the person must be an
active participant; a message they already sent with this ID is returned if the
conversation and words are the same, and is a conflict if not; only then must
`approval_id` be the current one; then Studio's relationship, block and rate
checks run. The result is an ordinary message from the person, with the usual
email reminder.

### First messages

`/contact` and `/start` need `can_start`. They name someone from the
[member directory](connected-app-member-api-v1.md#members-and-profiles-on-the-mac):
`directory_id` from that community's sign-in, and `member_id` and `user_id`
from the row. The server resolves the person again each time. The sign-in must
be the same account's, still stand, and have disclosed Members. It does not
need a current community bearer, so it works until the sign-in's own deadline.
The member must be listed now and `user_id` must still be theirs, so an "owner"
saved before ownership moved is 404 `member_not_found`. The two must be able to
message each other as members of that community. Someone on payment hold there,
a block in either direction, and yourself are 403 `message_not_allowed`.

`/contact` only reads. It returns the one conversation the two already have if
the person could reply in it now, and otherwise null. Its `Idempotency-Key` is
a lowercase UUID v4.

`/start` is called only when the person presses Send. It takes the same key,
text and approval rules as a reply. Studio's own send creates the conversation
and its first message together, or adds to the conversation that exists, so
nothing empty is left and two first messages share one conversation. A retry
returns the message that landed, even after a block or the end of the community
sign-in, as long as that sign-in's record remains. The same
ID with other words or another person is a conflict. Up to 15 new conversations
an hour are allowed, as on the web.

Checks run in this order: `start_not_allowed`, the text, a message already sent
with this ID, `approval_changed`, `directory_unavailable`, `member_not_found`,
`message_not_allowed`, `rate_limited`. A limit specific to new conversations
includes `error.scope = "new_conversations"`. Honor its `Retry-After` for
first messages while continuing to read and reply to existing conversations.

**Reading** never marks anything read. `through_seq` only moves forward and
stops at the last message.

**Matching** says whether a community sign-in saved on the Mac belongs to this
account. It reads the identity recorded at that sign-in and grants nothing.

## Errors

`{"error": {"code": "…"}}` and nothing else.

| Status | Codes |
|---|---|
| 400 | `invalid_request`, `invalid_client`, `invalid_grant`, `unsupported_grant_type`, `invalid_cursor`, `message_too_long` |
| 401 | `expired` (renew), `revoked`, `invalid_token`, `token_required`, `account_unavailable` |
| 403 | `send_denied`, `origin_denied`, `start_not_allowed`, `directory_unavailable`, `message_not_allowed` |
| 404 | `conversation_not_found`, `member_not_found`, `not_found` |
| 405 | `method_not_allowed` |
| 409 | `idempotency_key_conflict`, `approval_changed` |
| 429 | `rate_limited`, `too_early`, both with `Retry-After` |
| 503 | `service_unavailable` |

A 401 is always about the sign-in or its account. `account_unavailable` means
the email is no longer verified or current terms are not accepted; the sign-in
works again once that is fixed, unless a renewal was refused meanwhile.

## Limits

The edge allows 240 requests a minute per address and 120 per access token.
Convex allows 60 read marks a minute and 2,000 a day per person, shared with
connected apps, and the same 25 messages a minute as the web.


## Browser verification

Use the built app with synthetic sessions and an intercepted loopback callback. The check covers both approval durations, cancellation, login return, malformed input, unverified email and setup return. It never connects to a real member account.

```sh
npm run build
node scripts/mac_inbox_browser_proof.mjs
node scripts/mac_inbox_browser_proof.mjs --webkit
```
