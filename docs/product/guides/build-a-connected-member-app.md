---
id: product.guide.build_connected_member_app
title: Build a World or Custom App on PolyNet
audience: builder, llm
status: alpha-current
last_verified: 2026-12-14
---

# Build a World or Custom App on PolyNet

**Build a world for your community.** PolyNet *is* the backend — powering members, conversations, courses, pods, live call rooms, and your community's AI Guide. You control every pixel, 3D scene, and interaction.

Works on pure static sites, Three.js / WebGL / WebGPU worlds, Vite, React, Next.js, or Cloudflare Workers — with **zero backend auth server and zero API secrets to copy-paste.**

## 1. Connect in One Step via PolyNet MCP (Zero Secrets)

In Claude, Codex, or Cursor with the official **PolyNet MCP** connected, ask your agent to connect your website or world:

```json
polynet_connect_app({
  "community": "eon-city",
  "create_if_missing": true,
  "client_kind": "public",
  "name": "Eon City",
  "origin": "https://eoncity.io",
  "redirect_paths": ["/", "/explore"]
})
```

PolyNet creates or selects your community, registers your exact website origin as a **Public Browser App** (no `app_secret`, no `SESSION_SECRET`, no server proxy), and returns public config pointing at `https://www.polynet.ai`.

## 2. Install & Connect Your Frontend (`@polynet/app-sdk/browser`)

```bash
npm install https://www.polynet.ai/sdk/polynet-app-sdk-0.2.1.tgz
```

Add a button with `id="member-entry"` to the guest view. Restore the intended destination on return and keep any draft private until the member submits it.

```ts
import { connect, memberEntryLabel } from "@polynet/app-sdk/browser";

const city = connect({ community: "eon-city" });

// On page load: discovers config + admission offer, handles OAuth callback,
// restores any tab session, and revalidates live access via /member/me.
const state = await city.ready();

// Use one same-tab button for new and returning visitors. Don't open join_url first.
if (state.status === "guest" || state.status === "denied") {
  const button = document.querySelector<HTMLButtonElement>("#member-entry")!;
  button.textContent = memberEntryLabel(state.config.admission);
  button.onclick = async () => {
    button.disabled = true;
    try {
      await city.signIn(); // Optionally pass { continuation: { draft } } for private review on return.
    } catch {
      button.disabled = false;
      button.textContent = "Try signing in again";
    }
  };
}

if (state.status === "member") {
  const channels = await city.channels.list({ section: "shared" });
  const courses = await city.courses.list();
  // Start Guide turns only from an explicit user action (never automatically on mount):
  async function askGuide(text: string) {
    if (!state.me.guide.available) return;
    const turn = await city.guide.sendTurn({
      text,
      surface_context: { location: "promenade" },
    });
    return city.guide.streamTurn(turn.id, {
      onDelta: (_delta, fullText) => renderGuideStream(fullText),
    });
  }
}
```

### Browser Security Guarantees
- **OAuth 2.1 PKCE S256** + random `state` (35-minute sign-in transaction) + exact registered redirect URL.
- **4-hour `pmem_` bearer token** — held in memory or tab-scoped `sessionStorage` by default (never `localStorage` or cookies; pass `persistSession: false` for memory-only), and live-revalidated via `GET /apps/v1/member/me`.
- **Exact registered-origin CORS** (`credentials: "omit"`, never `*`).
- **No email disclosure** on public browser sign-in (pairwise `user.id`, `name`, `avatar_url`, and live `access` only).
- **Strict member ceiling** — even community owners stay strictly member-scoped (`isManager: false`) inside connected worlds.
- **Pure-query edge reads & fetch-SSE** — requests to `https://www.polynet.ai/apps/v1/*` run GET reads as pure Convex queries with Cloudflare edge rate limiting and stream Guide turns over `fetch`-SSE (`Authorization` header, never query strings).
- If your site sets a `Content-Security-Policy`, allow PolyNet's exact API origin in `connect-src` (e.g. `connect-src 'self' https://www.polynet.ai`). Keep `script-src 'self'`.

## 3. Available Member API Capabilities (All 28 Operations + Managed Characters + Live Guide SSE)

All three delegated scopes (`member:read`, `member:write`, `guide:chat`) are live:

- **Identity, admission & access:** `discover()` → `{ client_id, community, web_origin, scopes, admission }`; `me()` → `{ user, community, access: { allowed, tier, grants }, scopes, guide }`
- **Managed characters** share the community's Guide plan and member permissions. `characters.list()` (`GET /apps/v1/member/characters`) returns all active characters in one page, even with a smaller `limit`. It includes `slug`, `name`, `role`, `bio`, `avatar_url` and `location`. The member API omits the instructions field. The model receives those instructions, so keep secrets out.
- **Cross-device change feed:** `changes.list({ cursor, limit })` → `{ items, next_cursor, has_more, reset_required }` (resumable 7-day invalidation hints for threads, replies, reactions, pins, events, and pod updates). Consumers should retain `next_cursor` even when `has_more` is `false`, deduplicate hints by `change.id`, and perform a full authorized refresh when `reset_required` is `true`.
- **Channels & discussions:** `channels.list` (includes fail-closed `pinned_root_id`), `channels.markRead`, `threads.list`, `threads.get`, `threads.create`, `threads.replies`, `threads.reply` (roots/replies include `via_ai`), `reactions.set`
- **Courses & progress:** `courses.list`, `courses.get`, `courses.lessons`, `courses.progress`, `lessons.get`, `lessons.setDone`
- **Pods, events & live call rooms:** `pods.list`, `pods.get`, `pods.requestJoin`, `events.list`, `events.get`, `events.callRoom`, `events.joinCallRoom` (60s single-use participant-only PolyNet room handoff)
- **Authenticated Community Guide & Character Conversations (app-isolated history):** `guide.thread({ character? })`, `guide.sendTurn({ text, character?, surface_context? })` (`character` opens an isolated per-character conversation thread; `surface_context` takes `location` plus at most one resource target), `guide.getTurn`, `guide.streamTurn` (live `fetch`-SSE with `Last-Event-ID` reconnect & polling fallback), `guide.waitForTurn`, `guide.approvals({ character? })`, `guide.answerApproval`

### Characters and Guide conversations

Inspect `/communities/<slug>/builder/characters.json` and save characters with
`polynet_save_character`. A community can have 12 active characters and 48 in
total, including archives. Keep each name, role and bio on one line. Omit the
slug to derive a new one from the name. A collision returns `character_slug_exists`.
Pass the existing slug to update or archive a character.

Each character has its own history and pagination cursors. One turn can be
queued or running per member in your app and community. A pending approval
leaves the other characters available. Archiving a character prevents a pending
post from being approved. Retry an interrupted send with the same idempotency key.

When opening a thread, stream its `active_turn_id` if present. After
`guide.answerApproval`, both `done` and `declined` describe the card decision.
Call `guide.streamTurn(answer.turn_id)` to receive the follow-up.

## 4. Three.js / WebGL World Recipe

1. **Map world landmarks to PolyNet primitives in your app config** (e.g. Forum → `#general`, Academy → Courses, Societies → Pods, Amphitheatre → Live Events, Guide → Eon).
2. **Fetch on entry, window focus, and user actions — never inside `requestAnimationFrame`.**
3. **Drive 3D visual state from live PolyNet signals:**
   - Pulse a landmark beacon when `channel.unread` is true.
   - Open a clean HTML overlay on landmark click.
   - Unlock visual world states (lights, badges, private zones) from `me.access.grants` and `course.completed_count === course.lesson_count`.

## 5. Advanced: Confidential Server Mode (Custom Billing / Webhooks)

Only needed if your product runs its **own checkout or Stripe webhooks**. Register a confidential app under **Manage → Your app** and use `@polynet/app-sdk` + `@polynet/app-sdk/worker` for OAuth, access checks (`GET /apps/v1/access?email=`), and member operations with stateless AES-256-GCM sealed HttpOnly cookies (8-hour sessions). Server-only reporting endpoints (`POST /apps/v1/sales`, `POST /apps/v1/milestones`) and incoming `access.changed` webhooks are called directly over HTTP with your app secret / webhook signing secret. Confidential apps never downgrade to public browser mode.

## Copyable Prompt for Coding Agents (Codex / Claude)

> Use the PolyNet MCP tool `polynet_connect_app` to connect this website or Three.js world to my PolyNet community (creating the community if needed) for my exact origin. Then integrate `@polynet/app-sdk/browser` (`connect({ community })`) with zero backend auth proxy and zero API secrets. Call `await app.ready()` on load, wire Sign in (with optional `continuation`) / Sign out, check `state.me.guide.available` before sending Guide turns with `guide.streamTurn()`, map my custom UI or 3D landmarks to PolyNet's default primitives (channels, courses, pods, events, Guide), fetch only on entry/focus/user actions (never in animation loops), preserve the signed-out experience, and allow `https://www.polynet.ai` in CSP `connect-src`.
