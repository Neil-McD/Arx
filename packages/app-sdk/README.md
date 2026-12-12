# `@polynet/app-sdk`

Zero-dependency TypeScript SDK for creator-hosted PolyNet community apps (Cloudflare Workers, Node 22+, Vercel Edge).

- `@polynet/app-sdk` — OAuth 2.1 + PKCE (`authorize`, `exchange`, `revoke`) and server-to-server `/apps/v1/member/*` client.
- `@polynet/app-sdk/worker` — Stateless AES-256-GCM sealed HttpOnly cookie session helper with CSRF + same-origin validation (zero database or KV required).

See `docs/product/guides/build-a-connected-member-app.md` for full setup and coding-agent instructions.
