---
id: product.guide.build_connected_member_app
title: Build a Connected Member App
audience: builder, llm
status: alpha-current
last_verified: 2026-12-12
---

# Build a Connected Member App

Connect your own creator-hosted website or web app (Cloudflare Workers, Vercel, Node 22+) to your PolyNet community using `@polynet/app-sdk` — keeping 100% control over your design while PolyNet owns identity, membership, authorization, billing, and community data.

## Prerequisites (3 Environment Variables, Zero Database Required)

From **PolyNet → Manage → Your app**:
- `POLYNET_APP_ID` (`app_...`)
- `POLYNET_APP_SECRET` (`psk_...`, server-only — never expose in browser code)
- `POLYNET_API_ORIGIN` (shown under Your app)
- `SESSION_SECRET` (your own random 32+ character server secret for sealing HttpOnly cookies)

Register your exact callback URL (e.g. `https://yourdomain.com/api/auth/callback` or `http://127.0.0.1:8098/api/auth/callback` for local dev) under **Sign-in callbacks**.

## Available Delegated Scopes

| Scope | Grants | Availability |
|---|---|---|
| `member:read` | Verified member identity, live community access/grants, and visible community content (`GET /apps/v1/member/me`) | Live (Slice 1A) |
| `member:write` | Participate in channels, mark lessons done, request unpaid pods, join calls | Planned (Slices 1B–1C) |
| `guide:chat` | Authenticated community Guide conversations and app-scoped post cards | Planned (Slice 1D) |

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
      scopes: ["member:read"],
    });

    if (url.pathname === "/api/auth/login" && request.method === "GET") {
      return auth.login(request);
    }
    if (url.pathname === "/api/auth/callback" && request.method === "GET") {
      return auth.callback(request);
    }
    if (url.pathname === "/api/auth/logout" && request.method === "POST") {
      return auth.logout(request);
    }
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
    return new Response("Not found", { status: 404 });
  },
};
```

## Copyable Prompt for Coding Agents (Codex / Claude)

> Connect this website to my PolyNet community using `@polynet/app-sdk` and `@polynet/app-sdk/worker`. Keep `POLYNET_APP_SECRET` and `SESSION_SECRET` strictly server-side; never expose PolyNet credentials to the browser. Implement `/api/auth/login`, `/api/auth/callback`, `/api/auth/session`, and `/api/auth/logout` with stateless AES-256-GCM sealed HttpOnly cookies, exact-origin checks, and CSRF tokens. Preserve the existing visual design and signed-out experience, and progressively unlock member identity and live community state when signed in. Include tests for signed-out, invalid state, tampered cookies, expired/revoked sessions, and logout revocation.
