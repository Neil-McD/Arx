# `@polynet/app-sdk`

Zero-dependency TypeScript SDK for building custom web apps and interactive 3D/WebGL worlds powered by a PolyNet community.

- **`@polynet/app-sdk`**: PKCE S256 OAuth helpers, typed `createPolynetApp()` client covering member identity, channels, threads, replies, reactions, read cursors, courses, lessons, and progress with `Idempotency-Key` support and typed `PolynetError` handling.
- **`@polynet/app-sdk/worker`**: Stateless AES-256-GCM sealed HttpOnly cookie auth helpers (`login`, `callback`, `session`, `requireMember`, `requireCsrf`, `logout`) for Cloudflare Workers and Node 22+ servers — zero creator session database required.

See [docs/product/guides/build-a-connected-member-app.md](../../docs/product/guides/build-a-connected-member-app.md) for the complete guide, Worker example, and Three.js world recipe.
