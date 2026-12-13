---
id: product.guide.build_connected_member_app
title: Build a World or Custom App on PolyNet
audience: builder, llm
status: alpha-current
last_verified: 2026-12-12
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
  "name": "Eon City",
  "origin": "https://eoncity.io",
  "redirect_paths": ["/", "/explore"]
})
```

PolyNet creates or selects your community, registers your exact website origin as a **Public Browser App** (no `app_secret`, no `SESSION_SECRET`, no server proxy), and returns public config only.

## 2. Connect Your Frontend in 3 Lines (`@polynet/app-sdk/browser`)

```ts
import { connect } from "@polynet/app-sdk/browser";

const city = connect({ community: "eon-city" });

// On page load, handle OAuth PKCE callback if returning from PolyNet:
await city.handleCallback();

// Sign in when the user clicks "Sign in with PolyNet":
// await city.signIn();

if (city.isSignedIn()) {
  const me = await city.me();
  const channels = await city.channels.list({ section: "shared" });
  const courses = await city.courses.list();
  const turn = await city.guide.sendTurn({
    text: "What should I explore next?",
    surface_context: { location: "promenade" },
  });
  const reply = await city.guide.waitForTurn(turn.id);
}
```

### Browser Security Guarantees
- **OAuth 2.1 PKCE S256** + random `state` + exact registered redirect URL.
- **15-minute memory-only token** — never written to `localStorage` or cookies; renewed via top-level PolyNet sign-in.
- **Exact registered-origin CORS** (`credentials: "omit"`, never `*`).
- **No email disclosure** on public browser sign-in (pairwise `user.id`, `name`, `avatar_url`, and live `access` only).
- **Strict member ceiling** — even community owners stay strictly member-scoped (`isManager: false`) inside connected worlds.
- If your site sets a `Content-Security-Policy`, allow PolyNet's exact API origin in `connect-src` (e.g. `connect-src 'self' https://wry-hawk-715.convex.site`). Keep `script-src 'self'`.

## 3. Available Member API Capabilities (All 27 Operations)

All three delegated scopes (`member:read`, `member:write`, `guide:chat`) are live:

- **Identity & access:** `me()` → `{ user, community, access: { allowed, tier, grants }, scopes, guide }`
- **Channels & discussions:** `channels.list`, `channels.markRead`, `threads.list`, `threads.get`, `threads.create`, `threads.replies`, `threads.reply`, `reactions.set`
- **Courses & progress:** `courses.list`, `courses.get`, `courses.lessons`, `courses.progress`, `lessons.get`, `lessons.setDone`
- **Pods, events & live call rooms:** `pods.list`, `pods.get`, `pods.requestJoin`, `events.list`, `events.get`, `events.callRoom`, `events.joinCallRoom` (60s single-use participant-only PolyNet room handoff)
- **Authenticated Community Guide (app-isolated history):** `guide.thread`, `guide.sendTurn` (with `surface_context`), `guide.getTurn`, `guide.waitForTurn`, `guide.approvals`, `guide.answerApproval`

## 4. Three.js / WebGL World Recipe

1. **Map world landmarks to PolyNet primitives in your app config** (e.g. Forum → `#general`, Academy → Courses, Societies → Pods, Amphitheatre → Live Events, Guide → Eon).
2. **Fetch on entry, window focus, and user actions — never inside `requestAnimationFrame`.**
3. **Drive 3D visual state from live PolyNet signals:**
   - Pulse a landmark beacon when `channel.unread` is true.
   - Open a clean HTML overlay on landmark click.
   - Unlock visual world states (lights, badges, private zones) from `me.access.grants` and `course.completed_count === course.lesson_count`.

## 5. Advanced: Confidential Server Mode (Custom Billing / Webhooks)

Only needed if your product runs its **own checkout or Stripe webhooks** (`POST /apps/v1/sales`, `GET /apps/v1/access?email=`, `POST /apps/v1/milestones`). For those server-to-server flows, register a confidential app under **Manage → Your app** and use `@polynet/app-sdk` + `@polynet/app-sdk/worker` with stateless AES-256-GCM sealed HttpOnly cookies (8-hour sessions). Confidential apps never downgrade to public browser mode.

## Copyable Prompt for Coding Agents (Codex / Claude)

> Use the PolyNet MCP tool `polynet_connect_app` to connect this website or Three.js world to my PolyNet community (creating the community if needed) for my exact origin. Then integrate `@polynet/app-sdk/browser` (`connect({ community })`) with zero backend auth proxy and zero API secrets. Handle `handleCallback()` on load, wire Sign in / Sign out, map my custom UI or 3D landmarks to PolyNet's default primitives (channels, courses, pods, events, Guide), fetch only on entry/focus/user actions (never in animation loops), preserve the signed-out experience, and allow PolyNet's exact API origin in CSP `connect-src`.
