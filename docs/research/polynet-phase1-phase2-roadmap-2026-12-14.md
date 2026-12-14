# PolyNet Phase 1 & Phase 2 Architecture Roadmap (2026-12-14)

Synthesized from the three-way code audit (Gemini 4 Neon, Claude Opus 5.5, GPT-6.3 Astra) across PolyNet (`a9ac456d1`), Eon City (`3619466`), and `references/repos/`.

**Strategy:** PolyNet-first, Eon-pulled. Close the headless foundation gaps first (`60% → 95%`), migrate Eon City onto the published `@polynet/app-sdk` to prove one real human-to-human return loop, then ship narrow Phase 2A typed world objects before considering Phase 2B multi-actor generalization.

---

## Phase 1 — PolyNet Headless Foundation Parity (`60% → 95%`)

| Slice | Scope | Status |
|---|---|---|
| **1.1** | Expose fail-closed `pinned_root_id` on channels, `via_ai` on roots/replies, canonical `admission` (`entry`, `selling`, `plans`, `join_url`) on `/apps/v1/public/config`; retire `app_total` single-row `connectedAppBudgetCounters` writes; raise Guide `poll_after_ms` `1000 → 3000`; preserve `admission_url` / `blocked_reason` in SDK `PolynetError`. | Shipped (`d80bd2200`) |
| **1.2** | Move connected-app member reads to pure Convex `internalQuery` (set `memberCursorKey` at creation + lazy self-heal for legacy apps, compute Guide approval expiry as a read-time view); front `/apps/v1/*` on `polynet-edge` with an exact route map, Cloudflare Workers Rate Limiting bindings, and attestation header; add `CommunityAgentDO` SQLite chunk log + `GET /apps/v1/member/guide/turns/:id/events` edge SSE (reusing `cloudflare-agents` `ReplyStreams` pattern, allowlisting `delta | status | approval_required | done | error`). | Shipped (`1e2fe7615`) |
| **1.3** | Compile `@polynet/app-sdk` (`dist/*.js` + `.d.ts`), wire SDK tests into root Vitest, fix browser lifecycle bugs (`ready()`, continuation across sign-in, session persistence + live `/me` check, `fetch`-SSE client pointing at `www.polynet.ai`, mock client), reconcile docs/MCP/Studio prompts, pack-verified for npm publish. | Shipped (`6cea050de`) |
| **1.4** | Append-only `communityChanges` hint table (`by_community_at`, `by_user_at`, `by_at`, hourly 7-day TTL cron, ~10s cursor overlap, live audience filtering, no shared sequence counter) + `GET /apps/v1/member/changes?cursor=` + SDK `changes.list()`. | Shipped (Slice 1.4 — Phase 1 complete) |

### Eon City Pull-Test Checkpoint (Required Gate Before Phase 2A)
- Replace Eon City’s 544-line handwritten `polynet.ts`, 60-thread pin fingerprint hack, stale approval copy, and manual Guide polling with the published `@polynet/app-sdk`.
- Pass verified `thread_id` into Eon’s Guide context.
- Prove one real human-to-human Open Studio collaboration and return visit, plus a 10-minute external builder starter test.

---

## Phase 2 — Experience Engine Unlock

### Phase 2A — Typed World Objects & Deterministic Transitions (First)
- **Tables:** `communityObjectTypes` (versioned, pinned JSON-schema subset ≤8KB, no `$ref`, no regex `pattern`, per-type visibility), `communityObjects` (≤16KB `data`, no shared counters in `data`, static compound indexes), `communityObjectEvents` (`If-Match` revision check, idempotency receipts).
- **Fixed deterministic guards (no rules DSL):** `author | role | grant | agent_with_approval` (reusing `communityGuideQuestions` approval cards).
- **Wiring:** `communityObjectsCore.ts`, Member API `objects/:type` + transitions, MCP read/define/transition tools, `communityChanges` rows, and `object:<id>@<seq>` citations in memory review.

### Phase 2B — Multi-Actor Harness (`communityActors`, Deferred Until 2A Proven)
- Generalize `actorAgentKey` + `scopeKey = actor:<communityId>:<actorKey>` with `dormant | reactive` modes first (defer `autonomous` `actor_tick`).
- Per-actor usage subdivides `founderUsageCycles` (never adds to it); Core (`communityMemoryIndex`) vs. Archival (`communityNotes`) memory split with hard run caps; zero-cost coexistence with members’ own MCP agents (`viaAi`).
- Requires explicit update to `docs/core-contract.md` Invariant 11 and `AGENTS.md` §1/§6.

---

## Explicitly Cut / Deferred
- Sharded Convex read counters and per-day app read caps (writes stay strictly metered in Convex; reads are edge rate-limited per minute).
- Arbitrary rules DSL, creator-hosted server code (`polynet.page`), AI Town tick loops, dynamic schema/index slots, regex `pattern` in object schemas, and XP/currencies/marketplace catalogs.
