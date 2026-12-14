# `@polynet/app-sdk`

Zero-dependency TypeScript SDK for building custom web apps and interactive 3D/WebGL worlds powered by PolyNet.

## Browser Mode (Default — Zero Backend, Zero Secrets)

```ts
import { connect } from "@polynet/app-sdk/browser";

const city = connect({ community: "eon-city" });

// On page load: discovers config, handles OAuth PKCE callback, and revalidates
// any tab-scoped session against live GET /apps/v1/member/me.
const state = await city.ready();

if (state.status === "guest") {
  // Attach to your "Sign in with PolyNet" button (optional continuation survives sign-in):
  // await city.signIn({ continuation: { draft: "Hello world" } });
}

if (state.status === "member") {
  const channels = await city.channels.list({ section: "shared" });
  // Only start Guide turns from an explicit user action (e.g. form submit):
  async function askGuide(text: string) {
    if (!state.me.guide.available) return;
    const turn = await city.guide.sendTurn({
      text,
      surface_context: { location: "promenade" },
    });
    const reply = await city.guide.streamTurn(turn.id, {
      onDelta: (_delta, fullText) => console.log(fullText),
    });
    return reply;
  }
}
```

- Auto-discovers your community’s public browser app and canonical `admission` policy via `https://www.polynet.ai/apps/v1/public/config`.
- Handles OAuth 2.1 PKCE S256 (35-minute sign-in transaction with optional one-use `continuation` payload).
- Persists the 4-hour `pmem_` token in tab-scoped `sessionStorage` by default (never `localStorage`; opt out via `persistSession: false`) and revalidates live authority on `ready()`.
- Streams Guide replies over `fetch`-SSE (`guide.streamTurn`) with `Last-Event-ID` reconnect and automatic polling fallback.
- Includes `createMockBrowserClient()` for deterministic local development and unit tests.

## Confidential Server Mode (`@polynet/app-sdk` + `@polynet/app-sdk/worker`)

For server-backed apps running their own checkout or webhooks (`POST /apps/v1/sales`, `GET /apps/v1/access?email=`, `POST /apps/v1/milestones`) using stateless AES-256-GCM sealed HttpOnly cookies (8-hour sessions).

See [docs/product/guides/build-a-connected-member-app.md](../../docs/product/guides/build-a-connected-member-app.md) for the full guide and one-step `polynet_connect_app` MCP setup.
