# Polynet

**Communities that think, remember and act.**

Run your community on [PolyNet](https://www.polynet.ai) and build its landing
page on your own domain. PolyNet manages sign-in, membership, payments,
conversations, events, courses and the community agent. Your own coding agent
can work with these through the [official MCP](https://www.polynet.ai/runtime/mcp).

## Start with one prompt

Open **Settings → Your app → Copy setup prompt** in your community. Paste
it into your coding agent with your project open and add your goal.

> Build a landing page on my domain for this community. Read the current
> checkout settings through PolyNet MCP. Use the selected seller and show
> only confirmed offers. Let existing members sign in. Return new members
> here after payment and verified access. Test without real charges or live
> membership changes.

- **Just a link** — Use `checkout.join_url` or a native offer’s exact
  `checkout_url` from `/communities/<slug>/builder/plans.json`. No SDK needed.
- **Your own member experience** — Register the exact site origin, use the
  [browser SDK and starter](packages/app-sdk/README.md) and keep your domain
  and hosting. No secret or backend required.
- **Your own checkout** — Keep one seller for new memberships.
  [Connect an existing product, Stripe or Whop](docs/product/guides/connect-your-app.md).

[Landing page guide](docs/product/guides/build-a-connected-member-app.md) ·
[Connect MCP](docs/product/guides/connect-polynet-mcp.md)

![The founder's morning brief from the community agent, in Polynet Studio](docs/assets/readme/founder-brief.jpg)

## This repository

| Path | What it is |
|---|---|
| `convex/`, `shared/` | The backend, on [Convex](https://convex.dev) |
| `apps/web/` | Polynet Studio (React, Vite) |
| `packages/app-sdk/` | Browser starter and typed browser and server clients |
| `docs/` | Contracts and specs |
| `scripts/` | Contract proofs and the release gate |

Run the checks:

```bash
npm ci
npm run release:gate -- --mode=local
```

Self-hosting is possible (Convex can be self-hosted, and the edge runs on any
Cloudflare account) but isn't documented or supported yet.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems privately:
[SECURITY.md](SECURITY.md).

## License

Open source in two layers: **AGPL-3.0** for the platform and **MIT** for the
SDK and builder tools. See [LICENSING.md](LICENSING.md). The Polynet name
and logo are covered by [TRADEMARK.md](TRADEMARK.md).
