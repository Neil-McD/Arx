# Auth Session Architecture

Status: implemented reference architecture (stateless sealed-cookie model)

Scope: web authentication continuity for the same-origin auth bridge, WorkOS, Convex, and runtime HTTP

Goal: one simple, zero-database-load session lifecycle with direct browser-to-runtime authorization

## 1. Irreducible Model

The system has four jobs:

1. WorkOS proves identity and issues short-lived access tokens + rotating refresh tokens (with a built-in 30-second replay grace window for concurrent browser tabs).
2. One first-party `HttpOnly; Secure; SameSite=Lax` cookie on `www.polynet.ai` stores the session sealed with authenticated AES-256-GCM encryption (`api/auth/_cookies.js`), keeping the refresh token inaccessible to JavaScript and avoiding third-party cookie drops in Safari/Firefox.
3. The browser receives only replaceable, short-lived runtime access tokens (`access_token` + `expires_in`) and a compact public user snapshot.
4. Convex verifies the WorkOS JWT directly on every query, mutation, and HTTP action (`convex/auth.config.ts`) — No browser session rows are written.

## 2. Ownership

### Browser
- First-party `HttpOnly` sealed session cookie, inaccessible to application JavaScript
- Short-lived access token and public user snapshot in memory
- Tab-local sign-in UX state and visibility-gated auto-refresh

### Same-origin auth bridge (`api/auth/*`)
- `GET /api/auth/google/start` — starts hosted WorkOS AuthKit with PKCE. The historical path is retained for registered redirects. Email and Google both complete any required inbox verification on AuthKit, including resend, before a session exists. `with=google` goes straight to Google and falls back to AuthKit only when verification is needed.
- `GET /api/auth/google/callback` — exchanges PKCE code and seals the first-party session cookie directly
- `GET /api/auth/session` — unseals the cookie locally; serves fresh tokens with **zero network calls** and refreshes near expiry
- `POST /api/auth/refresh` — returns fresh tokens directly when non-forced; refreshes with WorkOS when near expiry or forced and re-seals the cookie
- `POST /api/auth/logout` — revokes the upstream WorkOS session by JWT `sid` claim before clearing the cookie

### Convex (`convex/httpAuth.ts`, `convex/auth.config.ts`, `convex/authActor.ts`)
- Pure stateless HTTP proxy routes protected by `X-Arx-Auth-Bridge-Secret` (`/runtime/auth_begin_google_sign_in`, `/runtime/auth_exchange_pkce_code`, `/runtime/auth_refresh_workos_token`, `/runtime/auth_revoke_workos_session`) — no session table access. Successful code exchange also seeds the actor and schedules verified checkout attachment.
- Verified application identity and authorization on every domain call
- The historical `authSessions` table has zero writers/readers and is retained only until its follow-up schema drop.

## 3. Refresh Concurrency & Multi-Tab Safety

Each sign-in attempt has its own signed, HttpOnly cookie scoped to `/api/auth`. The callback selects the cookie by OAuth state and verifies the signed state before using its verifier or return path. Completing or cancelling a sign-in clears only its own attempt. A new start retains at most three existing attempts it can see. Each expires after 20 minutes. Logout clears all visible pending attempts. During rollout, callbacks still accept a matching signed legacy cookie. Authenticated tabs continue to share a single browser session.

WorkOS enforces a 30-second refresh-token replay grace window: concurrent browser tabs presenting the same refresh token during rotation receive the exact same fresh access + refresh token pair and converge on the same sealed cookie without needing database locks or leader leases.

## 4. Lifetime, Deadlines, and Logout Confirmation

- **Idle lifetime:** 30 days, sliding via cookie touch on authenticated use (refreshed every 15+ minutes).
- **Absolute lifetime:** 90 days from initial sign-in, never extended.
- **Bounded browser requests:** Bootstrap, refresh, and logout share a 10-second deadline through response-body consumption.
- **Logout truth:** `POST /api/auth/logout` revokes the WorkOS session (`POST /user_management/sessions/revoke` via `/runtime/auth_revoke_workos_session`, 5-second bridge deadline) before clearing the cookie. On transient failures or timeouts, it returns `503 logout_unconfirmed` and keeps the cookie intact so retry succeeds idempotently.
- **Legacy cookies:** Pre-migration opaque session-ID cookies fail unsealing cleanly (`legacy_or_invalid`), clear the cookie on bootstrap, and prompt one normal sign-in.

## Sign-in monitoring

In Cloudflare Workers logs for `polynet-web`, filter structured logs by
`event = polynet_sign_in` and group by `attempt`. Each start has a random ID
stored in the signed flow cookie, independent of OAuth state. A `started`
event should end in `signed_in`, `start_failed` or `callback_failed`.
`needs_verification` marks a Google attempt that carried on at AuthKit.
A start without a matching outcome after the 20-minute cookie lifetime
indicates an incomplete attempt. A lost cookie can leave an unmatched failure.
Count attempts separately from users. WorkOS events distinguish challenges,
delivery and completed verifications. Never log addresses, codes or tokens.
