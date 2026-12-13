# `@polynet/app-sdk`

Zero-dependency TypeScript SDK for building custom web apps and interactive 3D/WebGL worlds powered by PolyNet.

- **`@polynet/app-sdk/browser` (Default — Zero Backend, Zero Secrets):**
  ```ts
  import { connect } from "@polynet/app-sdk/browser";
  const city = connect({ community: "eon-city" });
  await city.signIn();
  const channels = await city.channels.list();
  ```
  Auto-discovers your community's public browser app via exact origin, handles PKCE S256 sign-in, keeps the 15-minute member token strictly in memory, and exposes all 27 Member API operations directly from the browser.
- **`@polynet/app-sdk` + `@polynet/app-sdk/worker` (Confidential Server Mode):** For apps with custom billing (`/apps/v1/sales`), server-side access checks (`/apps/v1/access?email=`), or webhooks using stateless AES-256-GCM sealed HttpOnly cookies.

See [docs/product/guides/build-a-connected-member-app.md](../../docs/product/guides/build-a-connected-member-app.md) for the full guide, one-click `polynet_connect_app` MCP setup, and Three.js world recipe.
