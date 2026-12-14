# Market Benchmarks & Reference Repositories (2026-12-14)

Curated reference map for PolyNet’s connected-app ecosystem, stateful agent runtime, Convex-native world primitives, and future Experience Marketplace.

> **Usage rule:** Do not build speculative platform layers from these repos before a real world (starting with Eon City) pulls the requirement. Use these references when implementing the matching stage below.

---

## 1. Cloned Reference Repos (`references/repos/`, gitignored)

All 9 repositories below were shallow-cloned (`--depth 1`, ~552 MB total) into `references/repos/` in the active worktree. Because `.gitignore` excludes `references/repos/*`, use the re-clone script in §4 if starting from a fresh worktree.

| Local directory | Upstream repo | Pin | Category | Key files to inspect | What to steal | What to skip |
|---|---|---:|---|---|---|---|
| `references/repos/cloudflare-agents` | `cloudflare/agents` | `4d40001` | Edge actor runtime (matches `CommunityAgentDO`) | `packages/agents/`, `packages/ai-chat/`, `packages/codemode/`, `packages/voice/` | Hibernating Durable Objects + embedded SQLite, `@callable()` RPC, WebSocket client sync (`useAgent`) — directly informs killing 1s Guide polling & the 50k/day Convex read-mutation hotspot | Moving canonical product truth out of Convex |
| `references/repos/ai-town` | `a16z-infra/ai-town` | `9a1bd4c` | Convex-native persistent world | `ARCHITECTURE.md`, `convex/engine/`, `convex/aiTown/`, `convex/agent/` | Deterministic world engine (synchronous mutations + input queue) decoupled from slow async LLM `startOperation` actions that submit validated inputs back to the engine | 24/7 continuous tick loops burning compute and tokens with zero active humans |
| `references/repos/convex-agent` | `get-convex/agent` | `d9e9d80` | Convex-native agent component | `docs/`, `example/`, `playground/` | Delta-based reactive streaming (survives client disconnects, multi-observer sync) and built-in Convex hybrid vector + text cross-thread memory | Adopting a second conflicting agent harness instead of borrowing specific patterns |
| `references/repos/rivetkit` | `rivet-dev/rivetkit` | `181205c` | Rust `agentOS` actor & generated TS contract | `README.md`, `crates/actor/src/contract.rs` | Versioned capability contract and stale-generation fencing | Treating this checkout as a general TypeScript multi-actor framework or replacing Cloudflare Workers/DOs |
| `references/repos/whop-app-template` | `whopio/whop-nextjs-app-template` | `b003cd1` | Community apps & Experience marketplace | `app/experiences/[experienceId]/page.tsx`, `app/dashboard/[companyId]/page.tsx`, `app/discover/page.tsx`, `lib/whop-sdk.ts` | Clear 3-surface split (`experience`, `dashboard`, `discover`), entitlement-gated app experiences, sandbox vs. prod builder split | Whop’s lack of shared AI memory, managed community agents, and MCP-first world authoring |
| `references/repos/discord-embedded-app-sdk` | `discord/embedded-app-sdk` | `b5f4774` | Embedded app auth & host bridge | `src/`, `docs/`, `examples/` | Zero-secret PKCE handshake and tiny host-to-experience bridge ergonomics for `@polynet/app-sdk` | Iframe-only lock-in (PolyNet supports full custom origins like `eoncity.io`) |
| `references/repos/farcaster-miniapps` | `farcasterxyz/miniapps` | `370d7da` | 1-tap social distribution & manifest | `packages/`, `examples/` | Minimal manifest + 1-tap launch UX from a feed/discovery surface without multi-hop login friction | Crypto-wallet-only identity assumptions |
| `references/repos/letta-code` | `letta-ai/letta-code` | `55f0bff` | Self-editing tiered agent memory | `docs/`, harness & memory modules | Separating always-in-context **Core Memory** (identity/persona/active state) from on-demand **Archival/Recall Memory** — informs `CommunityAgentDO` compaction and per-actor `scopeKey` memory | Full standalone personal-agent workspace UI |
| `references/repos/instantdb` | `instantdb/instant` | `15358ad` | AI-friendly declarative schema & perms | `dev-llm-docs/`, `dev-llm-rules.md`, `client/` | Concise declarative `view / create / update / delete` permission rules evaluated on queries — inspiration for Stage 1 typed world objects and Stage 3 `polynet_apply` | Building a full dynamic relational database/migration engine on top of Convex |

*(Note: `letta-ai/letta` is now a stub README pointing to `letta-ai/letta-code`, so `letta-code` was cloned directly.)*

---

## 2. Market Benchmarks Not Cloned (Strategic Boundaries)

| Product / Repo | Why it matters | Takeaway for PolyNet |
|---|---|---|
| **SpacetimeDB** (`clockworklabs/SpacetimeDB`) | Relational DB + in-DB server modules ("reducers") powering MMORPG *BitCraft* at thousands of simultaneous players. | **Boundary marker:** Do not compete on 60fps global physics / game-server tick rates. PolyNet’s moat is identity, payments, permissions, shared cited memory, and agents. |
| **Altera Project Sid** (`altera-al/project-sid`) | 1,000-agent Minecraft civilization experiment (PIANO parallel cognitive modules). | **Cautionary benchmark:** Proves emergent NPC societies are compelling demos, but PolyNet wins by compounding **real human + BYO-MCP-agent collaboration**, not burning creator funds on autonomous NPC chatter. |
| **Skool / Circle / Heartbeat** | Incumbent community SaaS. | **Commercial baseline:** PolyNet’s Free tier matches what founders pay for elsewhere; Guide ($20) and Chief of Staff ($100) add Call Intelligence + living memory + proactive ops; Connected Apps + MCP break out of the fixed SaaS template. |

---

## 3. Which Reference to Open at Each PolyNet Stage

- **Slice A (Now — Eon front gate, DE attribution, `viaAi`):** No new references needed; ship the concrete fixes in Eon City + PolyNet.
- **Slice B (Scaling cliff & `@polynet/app-sdk` npm publish):**
  - Inspect `cloudflare-agents` (`packages/agents/`, `packages/ai-chat/`) + `convex-agent` (delta streaming) when removing the 50k/day `connectedAppBudgetCounters` read-mutation hotspot and replacing 1s polling.
  - Inspect `discord-embedded-app-sdk` + `farcaster-miniapps` + `whop-app-template` to tighten `@polynet/app-sdk` browser ergonomics before publishing to npm.
- **Stage 1 (Change Feed / SSE + 3-table Typed Objects & Deterministic Transitions):**
  - Inspect `ai-town/ARCHITECTURE.md` (`convex/engine/`) for the deterministic input/transition split on Convex, and `instantdb/dev-llm-docs/` for concise declarative permission expressions.
- **Stage 2 (Generalized `communityActors` — Dormant / Reactive / Autonomous):**
  - Inspect `cloudflare-agents` + `rivetkit` (hibernating actors + RPC) and `letta-code` (Core vs. Archival memory + compaction).
- **Stage 3 (`polynet_apply` declarative IaC + Preview / Discover Marketplace):**
  - Inspect `whop-app-template` (sandbox vs. production, `discover` / `dashboard` / `experience` views) and `farcaster-miniapps` (app manifests).

---

## 4. Re-Clone Script (For Fresh Worktrees)

```bash
DEST="references/repos"
mkdir -p "$DEST"
for entry in \
  "cloudflare/agents cloudflare-agents" \
  "a16z-infra/ai-town ai-town" \
  "get-convex/agent convex-agent" \
  "rivet-dev/rivetkit rivetkit" \
  "discord/embedded-app-sdk discord-embedded-app-sdk" \
  "farcasterxyz/miniapps farcaster-miniapps" \
  "whopio/whop-nextjs-app-template whop-app-template" \
  "letta-ai/letta-code letta-code" \
  "instantdb/instant instantdb"
do
  set -- $entry
  [ -d "$DEST/$2/.git" ] || git clone --depth 1 "https://github.com/$1.git" "$DEST/$2"
done
```
