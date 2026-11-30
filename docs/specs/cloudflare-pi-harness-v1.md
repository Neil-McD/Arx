# Cloudflare Pi Harness (v1 Spec)

Status: approved by Neil on 2026-11-30. Moves Polynet's live Pi agent execution loop
onto Cloudflare Agents SDK + Durable Objects (`PiHarness` / `@earendil-works/pi-durable`)
while keeping Convex as the canonical authority for users, memberships, role lenses,
funding budgets, tool authorization, stored messages, and memory.

## 1) Why

Polynet already runs `@earendil-works/pi-agent-core` inside Convex actions
(`shared/piRuntimeKernel.ts`, `convex/communityAgentRun.ts`). Moving the live Pi loop
to Cloudflare Durable Objects unlocks:

- **Refresh-proof streaming:** Hibernating WebSockets reconnect and replay an in-flight
  turn across page reloads, mobile sleep, and tab switches at $0 idle DO duration cost.
- **True mid-turn steering & instant stop:** Steers and cancellations go straight into
  the Durable Object's Pi inbox instead of polling a cancellation row in Convex.
- **Crash recovery & approval pause/resume:** Durable Object SQLite checkpoints tool
  steps so long-running Chief of Staff turns can survive restarts, pause on an approval
  card, and resume in the exact same turn hours later.

## 2) Authority Split (Non-Negotiable)

Per `AGENTS.md` §6:

- **Convex (canonical truth & authority):**
  - Identity, communities, memberships, entitlements, and role lenses (`member_private`,
    `builder_private`, `guide_public`, `worker`).
  - Founder funding admission, budget headroom, claim leases, settlement, and usage
    receipts (`convex/founderInference.ts`, `convex/founderInferenceRuntime.ts`).
  - Tool authorization and execution (`convex/agentTools.ts`, `shared/lens.ts`,
    `shared/communityTurnContract.ts`).
  - Canonical thread messages, run records, audit receipts, and community/personal memory.
- **Cloudflare Durable Object (`CommunityAgentDO` in `workers/polynet-agent/`):**
  - Ephemeral live turn state (Pi SQLite checkpoints, pending steer/follow-up inbox,
    active WebSocket fanout, OpenAI Responses streaming loop).
  - Never canonical product truth and never grants permissions or spends without a
    Convex-issued funding claim.

## 3) Runtime Isolation & Package Pins

- **Separate Worker (`workers/polynet-agent/`):** Deployed independently (`polynet-agent`
  and `polynet-agent-staging`) and reached from `polynet-web` via a Cloudflare Service
  Binding (`AGENT_RUNTIME`). Keeps `www.polynet.ai` auth/landing/MCP fast and isolated.
- **Durable Object keying:**
  - Private talks: `community:${communityId}:thread:${threadKey}` (strict 1:1 per member
    private thread so private words never share DO storage and concurrent members never
    contend on one DO).
  - Proactive worker (Slice 4): `community:${communityId}:worker`.
- **Pinned compatible packages (for Slice 2):**
  - `agents@0.34.1`
  - `@earendil-works/pi-durable@~1.6.1`
  - `@earendil-works/pi-ai@~1.6.1`
  - `@earendil-works/pi-schema@~1.6.1`
  - `@earendil-works/chord@~1.6.1`

## 4) Convex DO Bridge Contract (Slice 1)

Every bridge endpoint under `/runtime/agent_do/*` requires **double authentication**:
1. Constant-time `X-Arx-Auth-Bridge-Secret` matching `ARX_AUTH_BRIDGE_SECRET`.
2. Verified actor WorkOS Bearer JWT (`Authorization: Bearer ...` via `requireAuthenticatedActor`).

Neither credential alone is accepted.

### `POST /runtime/agent_do/admit`
Resolves membership, lens, funding admission, turn contract, community card/handbook/
memory layers, and budgeted conversation history via the exact same helpers as
`/runtime/runtime_turn`:
- Returns `{ ok: true, replay }` with zero funding claim if `idempotency_key` already
  produced a completed reply.
- Otherwise starts the cloud run (`ensureRuntimeRunStarted`), persists the user message
  if needed, resolves `admittedModelId`, claims founder funding
  (`claimCommunityInferenceFundingSession`), and returns the complete execution packet
  (`run_id`, `thread_id`, `thread_key`, `community_id`, `lens`, `admitted_model_id`,
  `max_output_tokens`, `prompt_cache_key`, `messages`, `tools`, `allowed_tool_names`,
  `budget`, `funding_session`, `user_message_key`, `assistant_message_key`).
- On any failure after starting the run, marks the run `error` and releases any claimed
  funding before responding.

### `POST /runtime/agent_do/tool`
Executes one tool call on behalf of an active DO run:
- Verifies the run exists, belongs to `actor.dbUserId`, matches `thread_id` and
  `community_id`, and has `status === "running"`.
- **Crash-recovery idempotency:** Looks up a persisted `do_tool_receipt` run event keyed
  by `${runId}:do_tool_receipt:${providerCallId}`. If present, returns the cached
  `RuntimeKernelToolExecutionResult` immediately without re-executing the tool.
- Re-derives the actor's live `TalkLens` from stored Convex state
  (`resolveRuntimeCommunityPromptContextInternal`) on every call, verifies
  `lensHasTool` + `talkToolNames` + `checkCommunityTurnToolCall`, normalizes arguments,
  executes `runAgentTool`, records `tool_call_started`, `tool_call_finished`, and
  `do_tool_receipt`, touches the run heartbeat, and returns the tool result.

### `POST /runtime/agent_do/settle`
Finalizes a DO run and settles or releases its founder funding claim:
- Verifies run ownership (`actor.dbUserId`, `thread_id`, `community_id`).
- **Idempotent on retry:** If the run is already finished (`status !== "running"`),
  returns `{ ok: true, already_settled: true, status: run.status }`.
- On `outcome: "completed"`: ensures provider-started is marked, persists the assistant
  message (`persistRuntimeAssistantMessage`), settles exact OpenAI token usage via
  `settleCommunityInferenceFundingSession`, and marks the run `"ok"`.
- On `outcome: "failed" | "cancelled"`: marks provider-started if `provider_started` is
  true, releases funding via `failCommunityInferenceFundingSession` (`indeterminate` if
  provider started, else `failed`), persists any partial assistant content, and marks the
  run `"error"` or `"cancelled"`.
- If a DO dies permanently before calling settle, Convex's existing funding receipt
  `leaseExpiresAt` mechanism releases the hold automatically.

## 5) Phased Rollout

1. **Slice 0 (this doc) + Slice 1:** Convex DO bridge (`/runtime/agent_do/admit`,
   `/tool`, `/settle`) + shared context builder extraction + Vitest behavioral suite.
2. **Slice 2:** `workers/polynet-agent/` Durable Object (`CommunityAgentDO` on
   `PiHarness` + Hibernating WebSocket + OpenAI Responses streaming + crash-recovery
   and steer/stop tests).
3. **Slice 3:** `polynet-web` Service Binding (`/api/agent/*`) + flag-gated opt-in in
   `shared/useWebTurnRunnerController.ts`, verified on staging (`scripts/guide_eval.mjs`)
   and Neil's test community with instant fallback to `/runtime/runtime_turn`.
4. **Slice 4:** Long-running proactive Chief of Staff turns with mid-turn approval-card
   pause/resume, then retire legacy Convex SSE turn loop after soak.
