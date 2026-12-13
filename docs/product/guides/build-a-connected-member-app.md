---
id: product.guide.build_connected_member_app
title: Build a World or Custom App on PolyNet
audience: builder, llm
status: alpha-current
last_verified: 2026-12-12
---

# Build a World or Custom App on PolyNet

**Build a world for your community.** PolyNet powers the members, conversations, learning, events, and AI behind it. You control every pixel, interaction, and experience.

Whether you are building a **Three.js / WebGL / WebGPU 3D world** (like Eon City's interactive waterfront), an interactive game-like community space, or a **custom web/SaaS app** on Cloudflare Workers, Vercel, or Node 22+, `@polynet/app-sdk` connects your frontend directly to PolyNet's default community primitives — **Channels, Threads, Replies, Reactions, Courses, Lessons, Progress, Pods, Events, and Guide** — while keeping 100% of your design and interaction layer in your hands.

## Prerequisites (Zero Creator Database Required)

From **PolyNet → Manage → Your app**:
- `POLYNET_APP_ID` (`app_...`)
- `POLYNET_APP_SECRET` (`psk_...`, server-only — never expose in browser code)
- `POLYNET_API_ORIGIN` (shown under Your app)
- `SESSION_SECRET` (your own random 32+ character server secret for sealing AES-256-GCM HttpOnly cookies)

Register your exact callback URL (e.g. `https://yourdomain.com/api/auth/callback` or `http://127.0.0.1:8098/api/auth/callback` for local dev) under **Sign-in callbacks**.

## Available Delegated Scopes

| Scope | Grants | Availability |
|---|---|---|
| `member:read` | Verified member identity, live access/grants, and visible channels, threads, replies, courses, lessons, and progress | Live |
| `member:write` | Post threads and replies, set reactions, mark channels read, and update own lesson completion (`Idempotency-Key` required on every POST) | Live |
| `guide:chat` | Authenticated app-scoped community Guide conversations, `surface_context`, and member-post approval cards | Live |

## Member API Capabilities (`member(token)`)

- **Identity & access:** `member.me()` → `{ user, community, access: { allowed, tier, grants }, scopes, guide }`
- **Channels & discussions:**
  - `member.channels.list({ section?, cursor?, limit? })` → includes `unread` and `latest_activity_at_ms`
  - `member.threads.list(slug, { cursor?, limit? })` → includes `preview`, `reply_count`, `can_reply`, `reactions`, `author`
  - `member.threads.get(id)` / `member.threads.create(slug, { text }, { idempotencyKey })`
  - `member.threads.replies(id, { cursor?, limit? })` / `member.threads.reply(id, { text }, { idempotencyKey })`
  - `member.reactions.set({ target_type, target_id, emoji, on }, { idempotencyKey })`
  - `member.channels.markRead(slug, { through_at_ms? }, { idempotencyKey })`
- **Courses & progress:**
  - `member.courses.list({ cursor?, limit? })` / `member.courses.get(id)` → includes `cover_url`, `lesson_count`, `completed_count`, `next_lesson_id`
  - `member.courses.lessons(id, { cursor?, limit? })` / `member.courses.progress(id, { cursor?, limit? })`
  - `member.lessons.get(id)` → includes `body_md`, `video_url`, `video_provider`, safe `links`, and `done`
  - `member.lessons.setDone(id, { done }, { idempotencyKey })`
- **Pods, events & live call rooms:**
  - `member.pods.list({ cursor?, limit? })` / `member.pods.get(slug)` / `member.pods.requestJoin(slug, { idempotencyKey })`
  - `member.events.list({ from?, to?, cursor?, limit? })` / `member.events.get(id, { occurrenceStartsAt })`
  - `member.events.callRoom(id, { occurrenceStartsAt })` → live participant join readiness (`can_join_now`, `blocked_reason`)
  - `member.events.joinCallRoom(id, { occurrence_starts_at }, { idempotencyKey })` → 60-second single-use participant-only PolyNet room handoff (`join_url`, `expires_at`, `role: "participant"`)
- **Authenticated Community Guide (app-isolated history):**
  - `member.guide.thread({ cursor?, limit? })` → app-scoped conversation messages + `active_turn_id`
  - `member.guide.sendTurn({ text, surface_context? }, { idempotencyKey })` → `202 GuideTurn`
  - `member.guide.getTurn(turnId)` / `member.guide.waitForTurn(turnId, options)` → polls until `completed`, `waiting_for_approval`, `failed`, or `cancelled`
  - `member.guide.approvals({ cursor?, limit? })` / `member.guide.answerApproval(id, { answer: "yes" | "no" }, { idempotencyKey })`

## Minimal Cloudflare Worker Example

```ts
import { createPolynetApp, PolynetError } from "@polynet/app-sdk";
import { createPolynetWorkerAuth } from "@polynet/app-sdk/worker";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const app = createPolynetApp({
      appId: env.POLYNET_APP_ID,
      appSecret: env.POLYNET_APP_SECRET,
      apiOrigin: env.POLYNET_API_ORIGIN,
    });
    const auth = createPolynetWorkerAuth({
      app,
      origin: env.PUBLIC_ORIGIN,
      callbackPath: "/api/auth/callback",
      sessionSecret: env.SESSION_SECRET,
      scopes: ["member:read", "member:write"],
    });

    if (url.pathname === "/api/auth/login" && request.method === "GET") return auth.login(request);
    if (url.pathname === "/api/auth/callback" && request.method === "GET") return auth.callback(request);
    if (url.pathname === "/api/auth/logout" && request.method === "POST") return auth.logout(request);

    if (url.pathname === "/api/auth/session" && request.method === "GET") {
      const session = await auth.session(request);
      if (!session) return Response.json({ signed_in: false }, { headers: { "cache-control": "private, no-store" } });
      try {
        const { member } = await auth.requireMember(request);
        const me = await member.me();
        return Response.json(
          { signed_in: true, csrf_token: session.csrfToken, me },
          { headers: { "cache-control": "private, no-store" } },
        );
      } catch (err) {
        if (err instanceof PolynetError && (err.status === 401 || err.status === 403)) {
          return Response.json(
            { signed_in: false },
            { headers: { "cache-control": "private, no-store", "set-cookie": auth.clearSessionCookieHeader() } },
          );
        }
        return Response.json({ error: "polynet_unavailable" }, { status: 503 });
      }
    }

    if (url.pathname === "/api/member/channels" && request.method === "GET") {
      const { member } = await auth.requireMember(request);
      return Response.json(await member.channels.list({ section: "shared" }), {
        headers: { "cache-control": "private, no-store" },
      });
    }

    if (url.pathname === "/api/member/threads" && request.method === "POST") {
      const { member } = await auth.requireMember(request);
      await auth.requireCsrf(request);
      const { channelSlug, text } = (await request.json()) as { channelSlug: string; text: string };
      const idempotencyKey = request.headers.get("idempotency-key") || crypto.randomUUID();
      const created = await member.threads.create(channelSlug, { text }, { idempotencyKey });
      return Response.json(created, { status: 201, headers: { "cache-control": "private, no-store" } });
    }

    return new Response("Not found", { status: 404 });
  },
};
```

## Three.js / WebGL World Recipe

When building an interactive 3D world (Three.js, React Three Fiber, WebGPU, or WebGL canvas) backed by PolyNet:

1. **Map world landmarks to PolyNet primitives in your app config** (never hardcode world names into PolyNet): e.g. `forumChannelSlug = "general"`, `academyCourseId = "..."`.
2. **Fetch on entry, window focus, and user actions — never inside `requestAnimationFrame`.**
3. **Drive 3D visual state from live PolyNet signals:**
   - Use `channel.unread` and `channel.latest_activity_at_ms` to pulse a landmark beacon when new discussion arrives.
   - Open a clean HTML overlay when a user clicks a 3D landmark (`GET /api/member/channels/:slug/threads` or `GET /api/member/courses`).
   - Use `me.access.grants` and `course.completed_count === course.lesson_count` to unlock visual world states (harbor lights, badges, or private landmarks).

```ts
// Hydrate scene landmarks once on entry and window focus (never in the render loop).
async function syncWorldBeacons(scene: { setBeacon: (landmark: string, lit: boolean) => void }) {
  const session = await fetch("/api/auth/session", { credentials: "same-origin" }).then((r) => r.json());
  if (!session.signed_in) return;

  const [channels, courses] = await Promise.all([
    fetch("/api/member/channels?section=shared", { credentials: "same-origin" }).then((r) => r.json()),
    fetch("/api/member/courses", { credentials: "same-origin" }).then((r) => r.json()),
  ]);

  const forum = channels.items.find((c: { slug: string }) => c.slug === "general");
  scene.setBeacon("forum", Boolean(forum?.unread));
  const completedAll =
    courses.items.length > 0 &&
    courses.items.every((c: { completed_count: number; lesson_count: number }) => c.lesson_count > 0 && c.completed_count >= c.lesson_count);
  scene.setBeacon("harbor-festival", completedAll);
}
```

## Copyable Prompt for Coding Agents (Codex / Claude)

> Connect this website or Three.js world to my PolyNet community using `@polynet/app-sdk` and `@polynet/app-sdk/worker`. Keep `POLYNET_APP_SECRET` and `SESSION_SECRET` strictly server-side; never expose PolyNet credentials to the browser. Implement `/api/auth/login`, `/api/auth/callback`, `/api/auth/session`, `/api/auth/logout`, and a strict allowlisted `/api/member/*` proxy with stateless AES-256-GCM sealed HttpOnly cookies, exact-origin checks, CSRF tokens, and `Idempotency-Key` headers on writes. Map my custom UI/landmarks to PolyNet's default primitives (channels, threads, replies, reactions, courses, lessons, progress) via config, fetch only on entry/focus/user actions (never in animation loops), preserve the signed-out visual experience, and include tests for auth, CSRF, error handling, and writes.
